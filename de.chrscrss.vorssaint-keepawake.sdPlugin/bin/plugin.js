"use strict";
// Vorssaint Keep Awake — OpenDeck / Stream Deck plugin.
// Toggle: sends Vorssaint's global Keep Awake shortcut via System Events.
// State:  Vorssaint holds the IOPM assertion "Vorssaint: keep the Mac awake" while active.

const { execFile } = require("node:child_process");
const WebSocket = require("ws");

const ASSERTION = "Vorssaint: keep the Mac awake";
const POLL_MS = 2000;
const DEFAULT_SETTINGS = { key: "K", control: true, option: true, command: true, shift: false, symbol: "vorssaint", longPress: "settings" };

// Key images per symbol: [off, on]. Paths are relative to the plugin folder.
const SYMBOLS = Object.fromEntries(["vorssaint", "coffee", "eye", "moon", "light"].map((n) => [n, [`imgs/${n}-off`, `imgs/${n}-on`]]));

// ANSI virtual key codes (layout independent, same as Vorssaint's kVK_ANSI_*).
const KEY_CODES = {
	A: 0, S: 1, D: 2, F: 3, H: 4, G: 5, Z: 6, X: 7, C: 8, V: 9, B: 11, Q: 12, W: 13, E: 14, R: 15,
	Y: 16, T: 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "9": 25, "7": 26, "8": 28,
	"0": 29, O: 31, U: 32, I: 34, P: 35, L: 37, J: 38, K: 40, N: 45, M: 46,
};

const LONG_PRESS_MS = 500;
const BUNDLE_ID = "com.vorssaint.utils";

// Long-press actions that Vorssaint only exposes as global shortcuts.
// [shortcut preference, fallback value, enabled by default] as registered by Vorssaint.
const LONG_PRESS = {
	island: ["notchShortcut", "control+option+command:34", false],
	clipboard: ["clipboardHistoryShortcut", "control+option+command:9", true],
	screenshot: ["screenshotShortcut", "control+option+command:21", false],
	shelf: ["shelfShortcut", "control+option+command:2", true],
	scratchpad: ["scratchpadShortcut", "control+option+command:45", false],
	commandBar: ["commandBarShortcut", "option:49", false],
};

function arg(name) {
	const i = process.argv.indexOf(name);
	return i >= 0 ? process.argv[i + 1] : undefined;
}

const port = arg("-port");
const pluginUUID = arg("-pluginUUID");
const registerEvent = arg("-registerEvent");
if (!port || !pluginUUID || !registerEvent) {
	console.error("Missing launch arguments", process.argv.slice(2));
	process.exit(1);
}

const contexts = new Set();
let settings = { ...DEFAULT_SETTINGS };
let lastState = null;
let pollTimer = null;

const ws = new WebSocket(`ws://127.0.0.1:${port}`);
const send = (msg) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(msg));

function run(cmd, args) {
	return new Promise((resolve) => {
		execFile(cmd, args, { timeout: 5000 }, (error, stdout, stderr) => resolve({ error, stdout: stdout || "", stderr: stderr || "" }));
	});
}

async function isRunning() {
	const { error } = await run("/usr/bin/pgrep", ["-x", "Vorssaint"]);
	return !error;
}

async function isKeepAwakeActive() {
	const { stdout } = await run("/usr/bin/pmset", ["-g", "assertions"]);
	return stdout.includes(ASSERTION);
}

function applySymbol(context) {
	const images = SYMBOLS[settings.symbol] || SYMBOLS.vorssaint;
	images.forEach((image, state) => send({ event: "setImage", context, payload: { image, state } }));
}

function applyState(state, force = false) {
	if (!force && state === lastState) return;
	lastState = state;
	console.log(`state -> ${state} (${contexts.size} key(s))`);
	for (const context of contexts) send({ event: "setState", context, payload: { state } });
}

async function refresh(force = false) {
	if (contexts.size === 0) return;
	applyState((await isKeepAwakeActive()) ? 1 : 0, force);
}

function startPolling() {
	if (pollTimer) return;
	pollTimer = setInterval(() => refresh(), POLL_MS);
}

function stopPollingIfIdle() {
	if (contexts.size === 0 && pollTimer) {
		clearInterval(pollTimer);
		pollTimer = null;
		lastState = null;
	}
}

function shortcutScript(s) {
	const code = KEY_CODES[String(s.key || "").toUpperCase()];
	if (code === undefined) return null;
	const mods = [];
	if (s.control) mods.push("control down");
	if (s.option) mods.push("option down");
	if (s.command) mods.push("command down");
	if (s.shift) mods.push("shift down");
	const using = mods.length ? ` using {${mods.join(", ")}}` : "";
	return `tell application "System Events" to key code ${code}${using}`;
}

async function toggle(context) {
	if (!(await isRunning())) {
		console.error("Vorssaint is not running");
		return send({ event: "showAlert", context });
	}
	const script = shortcutScript(settings);
	if (!script) {
		console.error("Invalid shortcut key", settings.key);
		return send({ event: "showAlert", context });
	}
	const { error, stderr } = await run("/usr/bin/osascript", ["-e", script]);
	if (error) {
		console.error("osascript failed (Accessibility permission for OpenDeck needed?):", stderr.trim() || error.message);
		return send({ event: "showAlert", context });
	}
	// Vorssaint toggles asynchronously; check twice so the icon flips quickly.
	for (const delay of [300, 900]) {
		await new Promise((r) => setTimeout(r, delay));
		await refresh();
	}
}

// Reads Vorssaint's own preference so a changed shortcut needs no plugin setup.
async function vorssaintPref(key) {
	const { error, stdout } = await run("/usr/bin/defaults", ["read", BUNDLE_ID, key]);
	return error ? null : stdout.trim();
}

async function longPress(context) {
	const action = settings.longPress;
	if (action === "none") return;
	const fail = (reason) => {
		console.error(`long press ${action}: ${reason}`);
		send({ event: "showAlert", context });
	};
	if (action === "settings") {
		// Opening an already running Vorssaint shows its settings.
		const { error, stderr } = await run("/usr/bin/open", ["-b", BUNDLE_ID]);
		return error ? fail(stderr.trim()) : undefined;
	}
	if (!LONG_PRESS[action]) return fail("unknown action");
	if (!(await isRunning())) return fail("Vorssaint is not running");
	const [key, fallback, enabledByDefault] = LONG_PRESS[action];
	const enabled = await vorssaintPref(`${key}Enabled`);
	if (!(enabled === null ? enabledByDefault : enabled === "1")) {
		return fail(`enable the shortcut in Vorssaint settings (${key})`);
	}
	const match = /^([a-z+]*):(\d+)$/.exec((await vorssaintPref(key)) || fallback);
	if (!match) return fail("unreadable shortcut");
	const using = match[1].split("+").filter(Boolean).map((m) => `${m} down`).join(", ");
	const script = `tell application "System Events" to key code ${match[2]}${using ? ` using {${using}}` : ""}`;
	const { error, stderr } = await run("/usr/bin/osascript", ["-e", script]);
	if (error) fail(stderr.trim() || error.message);
}

const presses = new Map(); // context -> pending long-press timer

function keyDown(context) {
	clearTimeout(presses.get(context));
	presses.set(context, setTimeout(() => {
		presses.delete(context);
		longPress(context);
	}, LONG_PRESS_MS));
}

// A short press toggles on release; after a long press the timer is already gone.
async function keyUp(context) {
	if (!presses.has(context)) return;
	clearTimeout(presses.get(context));
	presses.delete(context);
	await toggle(context);
}

ws.on("open", () => {
	send({ event: registerEvent, uuid: pluginUUID });
	send({ event: "getGlobalSettings", context: pluginUUID });
});

ws.on("message", async (raw) => {
	let msg;
	try {
		msg = JSON.parse(raw.toString());
	} catch {
		return;
	}
	switch (msg.event) {
		case "willAppear":
			console.log("willAppear", msg.context);
			contexts.add(msg.context);
			applySymbol(msg.context);
			startPolling();
			await refresh(true);
			break;
		case "willDisappear":
			contexts.delete(msg.context);
			stopPollingIfIdle();
			break;
		case "keyDown":
			keyDown(msg.context);
			break;
		case "keyUp":
			await keyUp(msg.context);
			break;
		case "didReceiveGlobalSettings":
			settings = { ...DEFAULT_SETTINGS, ...(msg.payload && msg.payload.settings) };
			for (const context of contexts) applySymbol(context);
			break;
	}
});

ws.on("close", () => process.exit(0));
ws.on("error", (e) => console.error("WebSocket error", e.message));
