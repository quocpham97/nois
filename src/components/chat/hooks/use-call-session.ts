"use client";

/**
 * The call state machine: placing a call, joining one, answering or declining a
 * ring, leaving, and the mic/cam controls.
 *
 * Also the thread record — every finished call leaves one row in its
 * conversation, written by the side that STARTED it (see docs/calls.md).
 * Caller-only keeps it to exactly one row even though every participant observes
 * the same hang-up, and a call missed while the callee was offline still reaches
 * them.
 */
import { useCallback, useEffect, useMemo, useRef } from "react";
import { toast } from "sonner";
import { type CallEvent, formatCallDuration } from "@/lib/chat-data";
import { callState } from "@/stores/call-store";
import { chat } from "@/stores/chat-store";
import { frameCryptoSupported } from "../call-frame-crypto";
import type { TypedSocket } from "@/stores/session-store";
import type { SignalMsg } from "../call-transport";
import { callKind, resolveUser, sfuFor, titleFor } from "../lib/call-identity";
import {
  type CallInfo,
  CALL_MAX_VIDEO,
  CAM_REQUEST_COOLDOWN_MS,
  RING_TIMEOUT_MS,
  camAllowed,
  getCamera,
  getMedia,
} from "../lib/call-types";
import type { CallIce } from "./use-call-ice";
import type { CallMedia } from "./use-call-media";

/**
 * A browser that can't do Encoded Transform can't seal frames, and an SFU call it
 * couldn't seal would be a call the server can read. There is no downgrade path on
 * purpose — refuse, and say why.
 *
 * Asked per call rather than per build, because a DM never reaches the SFU: its
 * media is peer-to-peer, so an old browser can still place one.
 */
function sfuUnavailable(usesSfu: boolean): boolean {
  if (!usesSfu || frameCryptoSupported()) return false;
  toast.error("This browser can't encrypt call media — calls need a newer version");
  return true;
}

const mediaDenied = (video: boolean) =>
  toast.error(
    video
      ? "Camera or microphone unavailable — check permissions"
      : "Microphone unavailable — check permissions",
  );

export type CallSession = ReturnType<typeof useCallSession>;

export function useCallSession({
  socket,
  userId,
  deviceId,
  ice,
  media,
  endCallRef,
  logCallEvent,
}: {
  socket: TypedSocket | null;
  userId: string;
  deviceId: string | null;
  ice: CallIce;
  media: CallMedia;
  endCallRef: React.RefObject<() => void>;
  logCallEvent: (groupId: string, call: CallEvent) => void;
}) {
  const {
    teardown,
    clearRingTimer,
    setLocalStream,
    openTransport,
    ringTimerRef,
    sendSignal,
    broadcastSignal,
  } = media;

  const loggedCallsRef = useRef<Set<string>>(new Set());
  /** When we last asked someone for their camera, per call — see `requestCam`. */
  const askedCamRef = useRef<{ callId: string; at: number } | null>(null);
  /** A camera toggle in flight. Turning one on is an await on a permission
   *  prompt, and a second press inside that window would acquire a second
   *  camera track — leaving one attached and the other held open with its light
   *  on and nothing to detach it. */
  const camBusyRef = useRef(false);

  /**
   * Tell the call what we are sending: one device, or everyone.
   *
   * Both shapes are needed because there is no room-wide relay and the server
   * remembers nothing about a call. Everyone announces to each new joiner as
   * they arrive, and re-announces to everyone whenever their own mic or camera
   * changes — which together is what makes camera state converge without any
   * per-call server state to replay.
   */
  const announceMedia = useCallback(
    (callId: string, toDeviceId?: string) => {
      const { micOn, camOn } = callState();
      const msg: SignalMsg = { type: "media-state", camOn, micOn };
      if (toDeviceId) sendSignal(toDeviceId, callId, msg);
      else broadcastSignal(callId, msg);
    },
    [sendSignal, broadcastSignal],
  );

  const recordCall = useCallback(
    (c: CallInfo, status: CallEvent["status"]) => {
      if (!c.outgoing || !c.groupId) return;
      if (loggedCallsRef.current.has(c.callId)) return;
      loggedCallsRef.current.add(c.callId);
      const mode = c.video ? "video" : "voice";
      // "answered" means media actually came up: an invite someone accepted but
      // that never connected is a no-answer, not a 0:00 conversation.
      const startedAt = c.startedAt;
      // Groups record how many were on the call; a DM's "2" is not worth saying.
      const joined = c.kind === "group" && c.peak > 1 ? { joined: c.peak } : {};
      if (status === "answered" && startedAt !== null) {
        logCallEvent(c.groupId, {
          mode,
          status: "answered",
          duration: formatCallDuration((Date.now() - startedAt) / 1000),
          ...joined,
        });
        return;
      }
      logCallEvent(c.groupId, {
        mode,
        status: status === "declined" ? "declined" : "unanswered",
        ...joined,
      });
    },
    [logCallEvent],
  );

  /** Forget a call's record slot without writing one (device migration). */
  const suppressRecord = useCallback((callId: string) => {
    loggedCallsRef.current.add(callId);
  }, []);

  /** Leave the call: tell the room, write the record if we own it, tear down. */
  const endCall = useCallback(() => {
    const c = callState().call;
    if (!c) return;
    if (c.phase !== "incoming") {
      socket?.emit("call:leave", { callId: c.callId, groupId: c.groupId });
    } else {
      socket?.emit("call:decline", {
        callId: c.callId,
        groupId: c.groupId,
        reason: "declined",
      });
    }
    if (c.phase === "active") toast("Call ended");
    recordCall(c, c.phase === "active" ? "answered" : "unanswered");
    teardown();
  }, [socket, recordCall, teardown]);

  const startCall = useCallback(
    async (groupId: string, video: boolean) => {
      if (callState().call) {
        toast.error("You're already in a call");
        return;
      }
      if (!socket || sfuUnavailable(sfuFor(groupId))) return;
      // Fetched alongside the permission prompt rather than before it, so a cold
      // credential cache costs nothing the user can perceive.
      const icePromise = ice.ensureIceServers();
      const ch = chat().groups[groupId];
      let stream: MediaStream;
      try {
        stream = await getMedia(video);
      } catch {
        mediaDenied(video);
        return;
      }
      setLocalStream(stream);
      const me = resolveUser(userId);
      await icePromise;
      socket.timeout(8000).emit("call:start", { groupId, video }, (err, res) => {
        if (err || !res?.ok) {
          const reason = !err && res && !res.ok ? res.reason : "error";
          toast.error(
            reason === "offline"
              ? ch?.type === "dm"
                ? `${ch.user?.name ?? "They"} isn't online right now`
                : "Nobody in this conversation is online right now"
              : reason === "unauthorized"
                ? "You can't start a call here"
                : "Couldn't start the call",
          );
          teardown();
          return;
        }
        // The server downgrades video in groups above the video cap; drop the
        // camera track so we don't hold the device for nothing.
        if (video && !res.video) {
          stream.getVideoTracks().forEach((t) => {
            t.stop();
            stream.removeTrack(t);
          });
          // Adopt it again so `camOn` is re-derived: we took this stream as one
          // with a camera, and it no longer has one.
          setLocalStream(stream);
        }
        callState().setCall({
          callId: res.callId,
          groupId,
          kind: callKind(groupId),
          title: titleFor(groupId, userId),
          starterId: userId,
          starter: me,
          peer: ch?.type === "dm" ? (ch.user ?? null) : null,
          video: res.video,
          phase: "outgoing",
          outgoing: true,
          startedAt: null,
          participants: [],
          peak: 1,
        });
        // Ready before anyone can join: `call:joined` is what triggers our offer,
        // and it can land immediately. `start` only after the ack, because the
        // server authorizes SFU calls on call-room membership and we are only in
        // the room once `call:start` has succeeded.
        void openTransport(res.callId, groupId, stream).start();
        // Nobody rang (a huddle) → no ring timeout; the call just waits.
        if (res.ringing) {
          ringTimerRef.current = setTimeout(() => {
            const c = callState().call;
            if (c?.callId === res.callId && c.participants.length === 0) {
              toast(
                c.kind === "dm"
                  ? `${c.title} didn't answer`
                  : "Nobody joined the call",
              );
              socket.emit("call:leave", { callId: c.callId, groupId });
              recordCall(c, "unanswered");
              teardown();
            }
          }, RING_TIMEOUT_MS);
        }
      });
    },
    [
      socket,
      userId,
      ice,
      recordCall,
      teardown,
      setLocalStream,
      openTransport,
      ringTimerRef,
    ],
  );

  /** Shared by accepting a ring and joining an ongoing call from the banner. */
  const joinCall = useCallback(
    async (target: {
      callId: string;
      groupId: string;
      video: boolean;
      starterId: string;
      /** Media we already hold (accepting a ring acquires it first). */
      stream?: MediaStream;
    }) => {
      if (!socket || sfuUnavailable(sfuFor(target.groupId))) return;
      const icePromise = ice.ensureIceServers();
      const { callId, groupId, video, starterId } = target;
      let stream = target.stream ?? null;
      if (!stream) {
        try {
          stream = await getMedia(video);
        } catch {
          mediaDenied(video);
          return;
        }
      }
      setLocalStream(stream);
      const ch = chat().groups[groupId];
      // Incumbents offer the moment `call:joined` lands, so both the credentials
      // and the transport must be in place before we announce ourselves — their
      // offers can beat our own join ack.
      await icePromise;
      const transport = openTransport(callId, groupId, stream);
      socket.timeout(8000).emit("call:join", { callId, groupId }, (err, res) => {
        if (err || !res?.ok) {
          const reason = !err && res && !res.ok ? res.reason : "error";
          toast.error(
            reason === "full"
              ? "That call is full"
              : reason === "gone"
                ? "That call has ended"
                : reason === "unauthorized"
                  ? "You can't join that call"
                  : "Couldn't join the call",
          );
          teardown();
          return;
        }
        const isVideoCall = res.video && video;
        const participants = res.participants
          .filter((p) => p.deviceId && p.deviceId !== deviceId)
          .map((p) => ({
            userId: p.userId,
            deviceId: p.deviceId,
            user: resolveUser(p.userId),
            stream: null,
            connected: false,
            // A guess until each of them announces — see `addParticipant`.
            camOn: isVideoCall,
            micOn: true,
          }));
        callState().setCall({
          callId,
          groupId,
          kind: callKind(groupId),
          title: titleFor(groupId, starterId),
          starterId,
          starter: resolveUser(starterId),
          peer: ch?.type === "dm" ? (ch.user ?? resolveUser(starterId)) : null,
          video: isVideoCall,
          phase: "connecting",
          // Derived from the id, not from who clicked: a starter who migrates
          // devices keeps ownership of the thread record.
          outgoing: starterId === userId,
          startedAt: null,
          participants,
          peak: participants.length + 1,
        });
        // Everyone here needs to know what we're sending — a voice call we are
        // joining with a camera on, say. Incumbents tell US the same way, from
        // their `call:joined` handler.
        announceMedia(callId);
        // We are the joiner, so we do not offer — every incumbent offers to us.
        // The SFU is the exception and doesn't care: `start` publishes our own
        // media, which both sides do independently. It waits for the ack because
        // the server authorizes on call-room membership.
        void transport.start();
      });
    },
    [
      socket,
      userId,
      deviceId,
      ice,
      teardown,
      setLocalStream,
      openTransport,
      announceMedia,
    ],
  );

  const acceptCall = useCallback(async () => {
    const c = callState().call;
    if (!c || !socket || c.phase !== "incoming") return;
    clearRingTimer();
    let stream: MediaStream;
    try {
      stream = await getMedia(c.video);
    } catch {
      mediaDenied(c.video);
      socket.emit("call:decline", {
        callId: c.callId,
        groupId: c.groupId,
        reason: "declined",
      });
      teardown();
      return;
    }
    // The call may have ended while the permission prompt was open.
    if (callState().call?.callId !== c.callId) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    await joinCall({
      callId: c.callId,
      groupId: c.groupId,
      video: c.video,
      starterId: c.starterId,
      stream,
    });
  }, [socket, clearRingTimer, joinCall, teardown]);

  const declineCall = useCallback(() => {
    const c = callState().call;
    if (!c || c.phase !== "incoming") return;
    socket?.emit("call:decline", {
      callId: c.callId,
      groupId: c.groupId,
      reason: "declined",
    });
    teardown();
  }, [socket, teardown]);

  const joinOngoing = useCallback(
    async (groupId: string) => {
      if (callState().call) {
        toast.error("You're already in a call");
        return;
      }
      const live = callState().ongoing[groupId];
      if (!live) return;
      await joinCall({
        callId: live.callId,
        groupId,
        video: live.video,
        starterId: live.starterId,
      });
    },
    [joinCall],
  );

  // Muting flips `track.enabled` — the track is already negotiated, so nothing
  // has to be renegotiated and every peer hears it at once.
  const toggleMic = useCallback(() => {
    const c = callState().call;
    const stream = media.localStreamRef.current;
    if (!c || !stream) return;
    const next = !callState().micOn;
    stream.getAudioTracks().forEach((t) => (t.enabled = next));
    callState().setMicOn(next);
    // So the others can show it. Cosmetic, but its absence is what made a muted
    // peer look like a silent one.
    announceMedia(c.callId);
  }, [media.localStreamRef, announceMedia]);

  /**
   * Turn the camera on or off, INCLUDING in a call that started as voice.
   *
   * A voice call has no camera track at all, so turning one on means acquiring
   * one mid-call and handing it to the transport, which swaps it into the video
   * sender negotiated at setup (`setVideoTrack`) — no renegotiation, no glare.
   *
   * Off means off: the track is stopped and detached rather than merely
   * disabled, so the camera light actually goes out. A disabled track keeps the
   * device open, which is not what "camera off" looks like to the person who
   * pressed it. Turning it back on re-acquires.
   */
  const toggleCam = useCallback(async () => {
    const c = callState().call;
    const stream = media.localStreamRef.current;
    if (!c || !stream || camBusyRef.current) return;
    camBusyRef.current = true;
    try {
      if (callState().camOn) {
        // Detach before releasing the device: a sender still pointed at a
        // stopped track leaves a frozen frame on the other side.
        await media.transportRef.current?.setVideoTrack(null);
        for (const t of stream.getVideoTracks()) {
          stream.removeTrack(t);
          t.stop();
        }
        callState().setCamOn(false);
        announceMedia(c.callId);
        return;
      }

      if (!camAllowed(c)) {
        toast(`Video is limited to ${CALL_MAX_VIDEO} people on a call`);
        return;
      }
      let track = stream.getVideoTracks()[0] ?? null;
      if (!track) {
        try {
          track = (await getCamera()).getVideoTracks()[0] ?? null;
        } catch {
          toast.error("Camera unavailable — check permissions");
          return;
        }
      }
      if (!track) return;
      // The prompt may have been open a while: this call could be over, or be a
      // different one entirely.
      if (callState().call?.callId !== c.callId) {
        track.stop();
        return;
      }
      stream.addTrack(track);
      await media.transportRef.current?.setVideoTrack(track);
      callState().setCamOn(true);
      // Whatever we were asked, we've answered it by doing it.
      callState().setCamRequest(null);
      announceMedia(c.callId);
    } finally {
      camBusyRef.current = false;
    }
  }, [media.localStreamRef, media.transportRef, announceMedia]);

  /**
   * Ask the others to turn their camera on — never turn it on for them.
   *
   * Rate-limited at the source rather than only ignorable on the far side: this
   * puts a prompt on someone else's screen about their own camera, and the
   * difference between asking and nagging is how often you can do it.
   */
  const requestCam = useCallback(() => {
    const c = callState().call;
    if (!c) return;
    const targets = c.participants.filter((p) => p.connected && !p.camOn);
    if (!targets.length) return;
    if (!camAllowed(c)) {
      toast(`Video is limited to ${CALL_MAX_VIDEO} people on a call`);
      return;
    }
    const asked = askedCamRef.current;
    if (
      asked?.callId === c.callId &&
      Date.now() - asked.at < CAM_REQUEST_COOLDOWN_MS
    ) {
      toast("Already asked — give them a moment");
      return;
    }
    askedCamRef.current = { callId: c.callId, at: Date.now() };
    for (const p of targets) {
      sendSignal(p.deviceId, c.callId, { type: "cam-request" });
    }
    toast(
      targets.length === 1
        ? `Asked ${targets[0].user.name.split(" ")[0]} to turn their camera on`
        : "Asked everyone to turn their camera on",
    );
  }, [sendSignal]);

  // The media layer ends calls on a failed leg or an un-sealable SFU call, and it
  // is built before this hook — so keep it pointed at the current closure.
  useEffect(() => {
    endCallRef.current = endCall;
  });

  return useMemo(
    () => ({
      startCall,
      joinCall,
      acceptCall,
      declineCall,
      joinOngoing,
      endCall,
      toggleMic,
      toggleCam,
      requestCam,
      announceMedia,
      recordCall,
      suppressRecord,
    }),
    [
      startCall,
      joinCall,
      acceptCall,
      declineCall,
      joinOngoing,
      endCall,
      toggleMic,
      toggleCam,
      requestCam,
      announceMedia,
      recordCall,
      suppressRecord,
    ],
  );
}
