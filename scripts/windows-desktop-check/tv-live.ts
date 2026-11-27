import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { EXTRACTED_PLUGINS } from "../../src/plugins/extracted-plugins";
import { Cdp, evaluate, sleep } from "../pane-chrome/browser";
import { testAppEnv } from "../test-app-env";

const [appDir, pluginDir, evidenceDir] = process.argv.slice(2);
if (!appDir || !pluginDir || !evidenceDir) {
  throw new Error("Expected app directory, TV checkout and evidence directory");
}
const app = resolve(appDir);
const out = resolve(evidenceDir);
const paneId = "macro-tv:smoke";
const cdpPort = 9222;
const readJson = async (path: string) => JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, ""));
const redact = (text: string) => text.replace(/https?:\/\/[^\s"<>]+/g, (url) => {
  try { return `[${new URL(url).hostname}]`; } catch { return "[URL]"; }
});

async function profileWithTv(profile: string): Promise<void> {
  const dataDir = join(profile, "data");
  const plugin = join(profile, "plugins", "tv");
  await mkdir(dataDir, { recursive: true });
  await cp(resolve(pluginDir), plugin, { recursive: true, filter: (path) => basename(path) !== ".git" });
  const layout = {
    dockRoot: { kind: "pane", instanceId: paneId },
    instances: [{ instanceId: paneId, paneId: "macro-tv", binding: { kind: "none" }, settings: { channelId: "bloomberg" } }],
    floating: [], detached: [],
  };
  await writeFile(join(profile, "config.json"), JSON.stringify({ dataDir }));
  await writeFile(join(profile, "desktop-window.json"), JSON.stringify({
    frame: { x: 35, y: 35, width: 1000, height: 680 }, maximized: false, fullscreen: false,
  }));
  await writeFile(join(dataDir, "config.json"), JSON.stringify({
    dataDir, onboardingComplete: true, theme: "dracula",
    telemetry: { crashReports: false, usage: false },
    seededPlugins: EXTRACTED_PLUGINS.map((plugin) => plugin.id),
    layout, layouts: [{ name: "TV smoke", layout, paneState: {}, focusedPaneId: paneId }], activeLayoutIndex: 0,
  }));
}

const paneSelector = `[data-gloom-role=pane-window][data-gloom-pane-id="${paneId}"]`;
const observeMessages = `(() => {
  if (window !== window.top) return;
  const events = window.tvSmokeEvents = [];
  document.addEventListener('DOMContentLoaded', () => { window.tvSmokeBooted = true; }, { once: true });
  window.addEventListener('message', event => {
    const frame = document.querySelector(${JSON.stringify(`${paneSelector} iframe`)});
    if (!frame || event.source !== frame.contentWindow || event.origin !== new URL(frame.src).origin || typeof event.data !== 'string') return;
    let payload;
    try { payload = JSON.parse(event.data); } catch { return; }
    const { event: kind, id, channel, info } = payload ?? {};
    if (typeof kind !== 'string' || events.length >= 400) return;
    const detail = typeof info === 'number' ? info : info?.playerState;
    if (kind === 'infoDelivery' && typeof detail !== 'number') return;
    events.push({ kind, id, channel, detail, at: Math.round(performance.now()) });
  });
})()`;
const readVideo = `video => video ? ({ time: video.currentTime, width: video.videoWidth, height: video.videoHeight,
  frames: video.getVideoPlaybackQuality().totalVideoFrames - video.getVideoPlaybackQuality().droppedVideoFrames,
  paused: video.paused, muted: video.muted, error: video.error?.message }) : null`;
const samplePane = `(() => {
  const pane = document.querySelector(${JSON.stringify(paneSelector)});
  return { booted: window.tvSmokeBooted === true, found: !!pane, protocol: location.protocol,
    selected: pane?.querySelector('[role=tab][aria-selected=true]')?.textContent?.trim(),
    status: pane?.querySelector('[data-gloom-role=pane-footer]')?.innerText,
    text: pane?.innerText.slice(0, 1200), embed: !!pane?.querySelector('iframe'),
    video: (${readVideo})(pane?.querySelector('video')), events: window.tvSmokeEvents ?? [] };
})()`;
const sampleEmbed = `({ video: (${readVideo})(document.querySelector('video')), error: document.querySelector('.ytp-error')?.innerText?.trim() })`;
type Video = { frames: number; time: number; width: number; height: number; paused: boolean; muted: boolean; error?: string };
type Pane = { found: boolean; booted: boolean; protocol: string; selected?: string; text?: string; status?: string;
  embed: boolean; video: Video | null; events: { kind: string; detail: number; at: number }[] };
type Target = { id: string; url: string; type: string; webSocketDebuggerUrl: string };
const targets = (): Promise<Target[]> => fetch(`http://127.0.0.1:${cdpPort}/json/list`, { signal: AbortSignal.timeout(1_000) })
  .then((response) => response.ok ? response.json() as Promise<Target[]> : [])
  .catch(() => []);
const buildPath = join(app, "Resources", "build.json");
const build = await readJson(buildPath);
if (process.arch !== "x64" || !build.availableRenderers?.includes("cef")) throw new Error("Expected the packaged Windows x64 CEF build");
await writeFile(buildPath, JSON.stringify({ ...build, chromiumFlags: { ...build.chromiumFlags, "mute-audio": true } }));
await mkdir(out, { recursive: true });
const profile = await mkdtemp(join(tmpdir(), "gloom-tv-live-"));
const stderr = join(profile, "app-stderr.log");
const report: Record<string, unknown> = { version: (await readJson(join(app, "Resources", "version.json"))).version,
  renderer: "packaged x64 CEF", git: process.env.GITHUB_SHA };
const samples: Record<string, unknown> = {};
let launcher: ReturnType<typeof Bun.spawn> | undefined;
let cdp: Cdp | undefined;
let embedCdp: Cdp | undefined;
let embedId: string | undefined;
const embedContexts = new Set<number>();

async function inspectEmbed(): Promise<{ video?: Video | null; error?: string } | undefined> {
  const view = (await targets()).find((target) => target.type === "iframe" && /^https:\/\/(?:www\.)?youtube(?:-nocookie)?\.com\/embed\//.test(target.url));
  if (view?.id !== embedId) {
    embedCdp?.close();
    embedCdp = view ? await Cdp.connect(view.webSocketDebuggerUrl).catch(() => undefined) : undefined;
    embedId = embedCdp ? view?.id : undefined;
  }
  const contextId = [...embedContexts].at(-1);
  if (!embedCdp && !contextId) return;
  const value = await (embedCdp ?? cdp!).send("Runtime.evaluate", {
    expression: sampleEmbed, returnByValue: true, ...(embedCdp ? {} : { contextId }),
  }, 2_000).catch(() => null);
  return value?.result?.value;
}

async function inspect(stage: string, limit: number, startAt = 0) {
  const deadline = Date.now() + limit;
  let pane: Pane | null = null;
  let baseline: Video | undefined;
  let lastVideo: Video | null | undefined;
  let embedError: string | undefined;
  let sawEmbed = false;
  let advanced = false;
  let sawFallback = false;
  while (Date.now() < deadline && launcher?.exitCode === null && cdp) {
    pane = await evaluate<Pane>(cdp, samplePane, 3_000);
    if (!pane?.found || !pane.booted) { await sleep(250); continue; }
    sawEmbed ||= pane.embed;
    const embed = pane.embed ? await inspectEmbed() : undefined;
    embedError = embed?.error || embedError;
    const video = embed?.video ?? pane.video;
    if (video) {
      lastVideo = video;
      if (video.frames && video.width && video.height && video.muted) {
        if (!baseline || video.frames < baseline.frames || video.time < baseline.time) baseline = video;
        advanced = video.frames > baseline.frames && video.time - baseline.time >= 0.75;
      }
    }
    sawFallback = /Open in browser/.test(pane.text ?? "") && /Try again/.test(pane.text ?? "");
    if (advanced || sawFallback) break;
    await sleep(250);
  }
  const result = { found: pane?.found === true, instrumented: pane?.booted === true, protocol: pane?.protocol, selected: pane?.selected,
    status: pane?.status, text: pane?.text && redact(pane.text), sawEmbed, embedError: embedError && redact(embedError),
    fallback: sawFallback, advanced, baseline, lastVideo, events: pane?.events.slice(startAt), eventCount: pane?.events.length ?? 0 };
  samples[stage] = result;
  console.log(`${stage}: ${JSON.stringify(result)}`);
  if (cdp) {
    const image = await cdp.send("Page.captureScreenshot", { format: "png" }, 3_000).catch(() => null);
    if (image?.data) await writeFile(join(out, `${stage}.png`), Buffer.from(image.data, "base64"));
  }
  return result;
}

async function click(selector: string, label: string): Promise<boolean> {
  if (!cdp) return false;
  const point = await evaluate<{ x: number; y: number } | null>(cdp, `(() => {
    const element = Array.from(document.querySelectorAll(${JSON.stringify(`${paneSelector} ${selector}`)}))
      .find(element => element.innerText.trim().includes(${JSON.stringify(label)}));
    if (!element) return null;
    const box = element.getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  })()`, 3_000);
  if (!point) return false;
  for (const type of ["mousePressed", "mouseReleased"]) {
    await cdp.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 }, 3_000);
  }
  return true;
}

async function pressPlayPause(): Promise<void> {
  if (!cdp) return;
  for (const type of ["keyDown", "keyUp"]) {
    await cdp.send("Input.dispatchKeyEvent", { type, key: "p", code: "KeyP", windowsVirtualKeyCode: 80 }, 3_000);
  }
}

try {
  await profileWithTv(profile);
  const bin = join(app, "bin");
  launcher = Bun.spawn([join(bin, "launcher.exe")], { cwd: bin,
    env: testAppEnv({ GLOOMBERB_HOME: profile, ELECTROBUN_CONSOLE: "1" }), stdout: "ignore", stderr: Bun.file(stderr) });
  const openBy = Date.now() + 40_000;
  while (Date.now() < openBy && launcher.exitCode === null && !cdp) {
    const view = (await targets()).find((target) => target.type === "page" && target.url.startsWith("views://mainview/"));
    if (view) cdp = await Cdp.connect(view.webSocketDebuggerUrl);
    else await sleep(250);
  }
  if (!cdp) throw new Error(`Main view not available (launcher exit: ${launcher.exitCode})`);
  cdp.on("Runtime.executionContextsCleared", () => embedContexts.clear());
  cdp.on("Runtime.executionContextCreated", ({ context }) => {
    if (context.auxData?.isDefault && /^https:\/\/(?:www\.)?youtube(?:-nocookie)?\.com$/.test(context.origin)) embedContexts.add(context.id);
  });
  cdp.on("Runtime.executionContextDestroyed", ({ executionContextId }) => embedContexts.delete(executionContextId));
  await cdp.send("Runtime.enable", {}, 3_000);
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: observeMessages }, 3_000);
  await cdp.send("Page.reload", {}, 3_000);
  const initial = await inspect("bloomberg", 45_000);
  if (!initial.found || !initial.instrumented) throw new Error("Reloaded view did not open TV with event capture");
  if (initial.advanced) {
    await pressPlayPause();
    await sleep(700);
    const embed = await inspectEmbed();
    const paused = await evaluate<Pane>(cdp, samplePane, 3_000);
    samples.paused = { status: paused?.status, video: embed?.video ?? paused?.video, events: paused?.events.slice(initial.eventCount) };
    await pressPlayPause();
    await inspect("resumed", 8_000, paused?.events.length);
  } else if (initial.fallback) {
    report.retryClicked = await click("button", "Try again");
    if (report.retryClicked) {
      await sleep(400);
      await inspect("retry", 29_000, initial.eventCount);
    }
  }
  const beforeSwitch = await evaluate<Pane>(cdp, samplePane, 3_000);
  report.channelClicked = await click("[role=tab]", "CNBC");
  if (report.channelClicked) {
    await sleep(400);
    await inspect("cnbc", 29_000, beforeSwitch?.events.length);
  }
} catch (error) {
  report.error = redact(String(error));
  process.exitCode = 1;
} finally {
  embedCdp?.close();
  cdp?.close();
  if (launcher?.exitCode === null) {
    Bun.spawnSync(["taskkill", "/PID", String(launcher.pid), "/T", "/F"], { timeout: 8_000 });
    await Promise.race([launcher.exited, sleep(1_500)]);
  }
  report.samples = samples;
  await writeFile(join(out, "live.json"), JSON.stringify(report, null, 2));
  if (report.error) await writeFile(join(out, "app-stderr.txt"), redact((await readFile(stderr, "utf8").catch(() => "")).slice(-16_000)));
  console.log(JSON.stringify(report));
  await rm(profile, { recursive: true, force: true }).catch(() => {});
}

