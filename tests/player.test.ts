import assert from "node:assert/strict";
import test from "node:test";
import {
  controlBlocked,
  DJ_CONTEXT,
  liveDisallows,
  liveState,
  nextHintFresh,
  playStateOverride,
  positionAt,
  previousIntent,
  LYRIC_LEAD_MS,
  stepLyricClock,
  type PositionSource,
} from "../src/lib/playerMath.ts";
import type { Device, PlaybackState } from "../src/lib/types.ts";

const track = {
  id: "t1",
  uri: "spotify:track:t1",
  name: "Song",
  artists: [{ id: "a1", name: "Artist" }],
  album: null,
  duration_ms: 180_000,
};

const device: Device = {
  id: "d1",
  name: "Computer",
  device_type: "Computer",
  is_active: true,
  volume_percent: 50,
  is_restricted: false,
  supports_volume: true,
};

function playing(progressMs: number, at: number): PositionSource {
  const server: PlaybackState = {
    is_playing: true,
    progress_ms: progressMs,
    shuffle_state: false,
    repeat_state: "off",
    device,
    item: track,
    context: null,
    disallows: null,
  };
  return { server, serverAt: at, overrides: null };
}

test("B14: optimistic pause anchors the interpolated position and holds it", () => {
  const s = playing(30_000, 0);
  assert.equal(positionAt(s, 4_000), 34_000);
  const paused: PositionSource = {
    ...s,
    overrides: { ...playStateOverride(s, false, 4_000), expiresAt: 6_500 },
  };
  assert.equal(positionAt(paused, 4_000), 34_000);
  assert.equal(positionAt(paused, 6_000), 34_000, "paused: no drift");
});

test("B14: optimistic resume continues from the anchored position", () => {
  const s: PositionSource = {
    ...playing(30_000, 0),
    server: { ...playing(30_000, 0).server!, is_playing: false },
  };
  assert.equal(positionAt(s, 4_000), 30_000, "paused on the server: no drift");
  const resumed: PositionSource = {
    ...s,
    overrides: { ...playStateOverride(s, true, 4_000), expiresAt: 6_500 },
  };
  assert.equal(positionAt(resumed, 5_000), 31_000);
});

test("position interpolation clamps to the effective track's duration", () => {
  const s = playing(179_000, 0);
  assert.equal(positionAt(s, 5_000), 180_000);
});

test("B03: Previous restarts once 3s in, goes back before that", () => {
  assert.equal(previousIntent(30_000), "restart");
  assert.equal(previousIntent(3_000), "restart");
  assert.equal(previousIntent(2_999), "previous");
  assert.equal(previousIntent(1_000), "previous");
  assert.equal(previousIntent(0), "previous");
});

test("B16: the next-track hint is trusted only for 10s", () => {
  assert.equal(nextHintFresh(0), true);
  assert.equal(nextHintFresh(10_000), true);
  assert.equal(nextHintFresh(10_001), false);
});

test("B07: a restricted device blocks every control", () => {
  const view = { device: { ...device, is_restricted: true }, disallows: null, repeat: "off" as const };
  for (const c of ["play", "pause", "seek", "next", "previous", "shuffle", "repeat", "volume"] as const) {
    assert.ok(controlBlocked(view, c), c);
  }
});

test("B07: volume follows supports_volume, not the reported number", () => {
  const view = { device: { ...device, supports_volume: false, volume_percent: 50 }, disallows: null, repeat: "off" as const };
  assert.ok(controlBlocked(view, "volume"));
  assert.equal(controlBlocked(view, "play"), null);
  assert.equal(controlBlocked({ ...view, device: null }, "volume"), null, "no device known: nothing to block on");
});

test("B07: disallows map to their controls", () => {
  const base = { device, repeat: "off" as const };
  assert.ok(controlBlocked({ ...base, disallows: { pausing: true } }, "pause"));
  assert.equal(controlBlocked({ ...base, disallows: { pausing: true } }, "play"), null);
  assert.ok(controlBlocked({ ...base, disallows: { resuming: true } }, "play"));
  assert.ok(controlBlocked({ ...base, disallows: { seeking: true } }, "seek"));
  assert.ok(controlBlocked({ ...base, disallows: { skipping_next: true } }, "next"));
  assert.ok(controlBlocked({ ...base, disallows: { skipping_prev: true } }, "previous"));
  assert.ok(controlBlocked({ ...base, disallows: { toggling_shuffle: true } }, "shuffle"));
  assert.equal(controlBlocked({ ...base, disallows: {} }, "next"), null);
});

test("B07: repeat is blocked by the toggle its next step needs", () => {
  const d = { toggling_repeat_track: true };
  assert.equal(controlBlocked({ device, disallows: d, repeat: "off" }, "repeat"), null, "off → context");
  assert.ok(controlBlocked({ device, disallows: d, repeat: "context" }, "repeat"), "context → track");
  const c = { toggling_repeat_context: true };
  assert.ok(controlBlocked({ device, disallows: c, repeat: "off" }, "repeat"));
  assert.ok(controlBlocked({ device, disallows: c, repeat: "track" }, "repeat"), "track → off");
});

test("a play/pause flip ignores the old state's pausing/resuming refusals until the snapshot catches up", () => {
  // Reported while playing: resuming is refused (it is already playing).
  const playingReport = { resuming: true, skipping_prev: true };
  const view = (playing: boolean) => ({
    device,
    disallows: liveDisallows(playingReport, true, playing),
    repeat: "off" as const,
  });
  // Paused optimistically: the old refusal must not block the resume.
  assert.equal(controlBlocked(view(false), "play"), null);
  // Other refusals still hold.
  assert.notEqual(controlBlocked(view(false), "previous"), null);
  // Agreeing states keep the report as is (same object, no copy).
  assert.equal(liveDisallows(playingReport, true, true), playingReport);
  // A flipped view is stable across reads (useShallow needs a stable ref).
  assert.equal(liveDisallows(playingReport, true, false), liveDisallows(playingReport, true, false));
  // A paused report's refusal to resume (a real restriction) still applies.
  assert.notEqual(
    controlBlocked({ device, disallows: liveDisallows({ resuming: true }, false, false), repeat: "off" }, "play"),
    null,
  );
});

test("the lyric clock keeps its lead on the song at its own tick, whatever the display", () => {
  // Ticks land on display frames. Every field frame: 16.7 ms at 60Hz, 18.2
  // at 165Hz (every third vsync), 20.8 at 144Hz. The ~10Hz clock: ~109 ms
  // apart at 165Hz, 104 at 144Hz, 100 at 60Hz; the old timer clock ticked
  // every 67 ms.
  for (const tick of [1000 / 60, 3000 / 165, 3000 / 144, 109.1, 104.2, 100, 67]) {
    let shown: number | null = null;
    let target = 30_000;
    for (let i = 0; i < 200; i++) {
      target += tick;
      shown = stepLyricClock(shown, target, tick, true);
    }
    const lead = shown! - target;
    assert.ok(Math.abs(lead - LYRIC_LEAD_MS) < 1, `${tick} ms ticks: lead ${lead.toFixed(1)} ms`);
  }
});

test("the lyric clock snaps on a seek, glides when paused, and never runs backward while playing", () => {
  assert.equal(stepLyricClock(10_000, 60_000, 100, true), 60_000 + LYRIC_LEAD_MS);
  assert.equal(stepLyricClock(null, 5_000, 100, false), 5_000);
  // Ahead of a correction while playing: slows, never steps back.
  const ahead = stepLyricClock(10_400, 10_000, 100, true);
  assert.ok(ahead > 10_400 && ahead < 10_500);
  // Paused: moves a third of the way per 100 ms.
  assert.ok(Math.abs(stepLyricClock(10_000, 10_300, 100, false) - 10_100) < 1e-9);
  // A stall can't fling it forward: at most two ticks of motion (warped).
  assert.ok(stepLyricClock(10_000, 10_000, 5_000, true) <= 10_000 + 200 * 1.45);
});

test("a client stopped with nothing loaded is nothing playing", () => {
  const { server } = playing(0, 0);
  const shell = { ...server!, item: null, is_playing: false };
  assert.equal(liveState(shell), null);
  assert.equal(liveState(null), null);
  assert.equal(liveState(server), server);
  const unnamed = { ...shell, is_playing: true };
  assert.equal(liveState(unnamed), unnamed);
  const dj = { ...shell, context: { uri: DJ_CONTEXT, context_type: "playlist" } };
  assert.equal(liveState(dj), dj, "the DJ between songs");
});
