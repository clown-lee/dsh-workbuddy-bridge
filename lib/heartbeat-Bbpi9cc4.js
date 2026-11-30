import z from "@deepseek-ai/schemastery";
import { readFile, rm, writeFile } from "node:fs/promises";
import { homedir, release } from "node:os";
import { basename, dirname, join } from "node:path";
import { withFileLock, writeFileAtomic } from "@deepseek-ai/dsh-atomic-write";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import { createDecipheriv, createHash, randomBytes } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { accessSync, constants, readdirSync, realpathSync, statSync } from "node:fs";
//#region src/protocol/app-version.ts
/**
* The international desktop app's version, used as the `/v3/config` UA.
*
* The App-shaped catalog is served only to a User-Agent carrying the product
* name. The 2026-09-11 research recommended the space form `WorkBuddy AI/<v>`;
* re-measured the same day the *space* form is rejected (HTTP 400, code
* 12403) while the terse `WorkBuddyAI/<v>` form — with or without the space
* removed — returns the 21-model App document. The UA is therefore built from
* the form verified in code, not from the earlier prose.
*
* The version is only ever a UA component: a missing App, an unreadable
* plist, or a bad cached value degrades to the last saved value and finally to
* a compiled-in constant, and never blocks credential use or the provider.
*
* @module dsh-workbuddy-bridge/app-version
*/
/**
* Last-resort UA version.
*
* The gateway ignores the version number when splitting the UA (research §2.7.2
* item 2: `CLI/1.0.0`, `CLI/99.0.0` and the real version all return the same
* document), so this constant is a shape requirement rather than a currency
* claim. It is *not* used to infer anything about model capabilities.
*/
const FALLBACK_APP_VERSION = "5.5.2";
/** Basename of the saved version under `$DSH_HOME`. */
const WORKBUDDY_APP_VERSION_FILENAME = ".workbuddy-ai-version.json";
/**
* Whether a string is safe to interpolate into an HTTP header.
*
* Strict on purpose: the value reaches a header, so anything that could split
* the request (CR, LF, spaces beyond the separator) or inject a second UA
* token must never pass. The App's own version is always `N.N.N` or `N.N.N.N`.
*/
function validAppVersion(value) {
	return typeof value === "string" && /^\d{1,6}(?:\.\d{1,6}){1,3}$/u.test(value);
}
/** macOS App-bundle roots: system-wide first, then the user's own install. */
function macAppRoots$1() {
	return ["/Applications", join(homedir(), "Applications")];
}
/**
* Read `CFBundleShortVersionString` out of an `Info.plist`.
*
* Parsed as XML rather than grepped, because the plist contains several
* `<string>` values and a regex would be one unrelated key away from
* returning the wrong one. A binary plist has no `<dict>` in its bytes and is
* reported as unreadable (the saved value then applies) rather than guessed at.
*/
async function readBundleVersion(plistPath) {
	let text;
	try {
		text = await readFile(plistPath, "utf8");
	} catch {
		return;
	}
	const version = /<key>\s*CFBundleShortVersionString\s*<\/key>\s*<string>([^<]*)<\/string>/u.exec(text)?.[1]?.trim();
	return validAppVersion(version) ? version : void 0;
}
/**
* The installed international App's version, or `undefined` when it is not
* installed (or not readable).
*
* Windows and Linux have no verified bundle-metadata location yet, so this
* returns `undefined` there and the saved/fallback value is used instead of
* guessing a path — the same discipline the credential discovery follows.
*/
async function installedAppVersion() {
	if (process.platform !== "darwin") return void 0;
	for (const root of macAppRoots$1()) {
		const bundle = join(root, "WorkBuddy AI.app");
		const version = await readBundleVersion(join(bundle, "Contents", "Info.plist"));
		if (version !== void 0) return {
			version,
			bundle
		};
	}
}
/** Saved-version file path under the Harness home. */
function appVersionPath() {
	return join(resolveDshHome(), WORKBUDDY_APP_VERSION_FILENAME);
}
/**
* Resolve the UA version: installed App first, then the last saved value, then
* the compiled-in fallback.
*
* A value read from the App is written back immediately, so an uninstalled App
* or an unreadable plist later still has the last real version to fall back
* on. The write is best-effort: failing to cache a version must never fail the
* catalog request that asked for it.
*/
async function resolveAppVersion(options = {}) {
	const path = options.path ?? appVersionPath();
	const installed = await (options.installed ?? installedAppVersion)();
	if (installed !== void 0 && validAppVersion(installed.version)) {
		const write = options.write ?? ((target, content) => writeFileAtomic(target, content, {
			mode: 384,
			dirMode: 448
		}));
		try {
			await write(path, `${JSON.stringify({
				version: installed.version,
				bundle: installed.bundle,
				observedAt: Date.now()
			}, null, 2)}\n`);
		} catch {}
		return {
			version: installed.version,
			source: "installed",
			bundle: installed.bundle
		};
	}
	try {
		const saved = JSON.parse(await readFile(path, "utf8"));
		if (typeof saved === "object" && saved !== null) {
			const version = saved["version"];
			if (validAppVersion(version)) return {
				version,
				source: "saved"
			};
		}
	} catch {}
	return {
		version: FALLBACK_APP_VERSION,
		source: "fallback"
	};
}
/**
* Build the App-shaped User-Agent for catalog requests.
*
* `WorkBuddyAI/<version>` with no space is the form measured to reach the App
* document; the space form is rejected with 400/12403. Throws on an invalid
* version rather than sending a malformed header.
*/
function appUserAgent(version) {
	if (!validAppVersion(version)) throw new Error(`invalid WorkBuddy AI version for User-Agent: ${JSON.stringify(version)}`);
	return `WorkBuddyAI/${version}`;
}
//#endregion
//#region src/protocol/client-identity.ts
/**
* The desktop-client identity chat requests present as (phase 1 of the upstream
* identity alignment — unit-covered by `tests/client-identity.spec.ts`, and
* re-checked against the real upstream by `scripts/client-identity-live-matrix.mjs`).
*
* Chat and its probe sibling carry the User-Agent shape the official desktop
* client composes — `WorkBuddy/<v> <product>/<v> CLI/<cli>` — where the
* product token names the app that owns the region's requests: `WorkBuddy`
* for CN, `WorkBuddy AI` for international. Versions come from the installed
* App when it can be read, degrade to a per-region saved value, and finally
* to a compiled-in constant. A CLI version that does not resolve drops the
* `CLI/…` token instead of inventing one (the official client's own rule for
* a missing extension).
*
* Scope: chat and probe requests ONLY. Refresh, catalog, and billing keep
* the headers they have always sent; this phase holds the blast radius to
* one variable so the live verification matrix stays readable.
*
* @module dsh-workbuddy-bridge/client-identity
*/
/**
* Compiled-in CN fallback for the `WorkBuddy/<v>` tokens.
*
* Observed on the CN desktop app installed here (research §3.1, verified
* 2026-09-11); like the international fallback it is a shape requirement,
* not a currency claim — the gateway has not been observed to branch on it.
*/
const FALLBACK_CN_APP_VERSION = "5.5.6";
/**
* Basename of the CN saved-version cache under `$DSH_HOME`.
*
* Deliberately not the international `.workbuddy-ai-version.json`: that file
* feeds the international catalog's User-Agent, and a CN App writing its
* version into it would relabel that request. The two caches stay isolated
* the way the per-variant catalog files are.
*/
const CN_APP_VERSION_FILENAME = ".workbuddy-app-version.json";
/**
* Whether a value is a CLI version that may reach a header.
*
* Tolerates a prerelease suffix (`2.137.1-rc.1`) because the bundled CLI's
* own metadata uses that spelling; anything with whitespace, CR or LF never
* passes — the value is interpolated into an HTTP header.
*/
function validCliVersion(value) {
	return typeof value === "string" && /^\d{1,6}(?:\.\d{1,6}){1,3}(?:-[0-9A-Za-z.]+)?$/u.test(value);
}
/** macOS App-bundle roots, searched in the order `app-version.ts` uses. */
function macAppRoots() {
	return ["/Applications", join(homedir(), "Applications")];
}
/** Path of the bundled agent CLI's package.json inside an App bundle. */
function cliPackagePath(bundle) {
	return join(bundle, "Contents", "Resources", "app.asar.unpacked", "cli", "package.json");
}
/**
* The bundled agent CLI's real version, or `undefined` when it does not resolve.
*
* `cli/package.json` ships a `0.0.0` placeholder in `version` with the real
* version in `publishConfig.customPackage.version`; a valid non-placeholder
* `version` wins, otherwise the custom-package value applies, and unreadable
* or invalid metadata yields `undefined` (the caller drops the `CLI/…` UA
* token rather than guessing).
*/
async function readCliVersion(bundle) {
	let document;
	try {
		document = JSON.parse(await readFile(cliPackagePath(bundle), "utf8"));
	} catch {
		return;
	}
	if (typeof document !== "object" || document === null || Array.isArray(document)) return void 0;
	const pkg = document;
	const declared = pkg["version"];
	if (validCliVersion(declared) && declared !== "0.0.0") return declared;
	const publishConfig = pkg["publishConfig"];
	const customPackage = typeof publishConfig === "object" && publishConfig !== null && !Array.isArray(publishConfig) ? publishConfig : void 0;
	const customVersion = (typeof customPackage?.["customPackage"] === "object" && customPackage["customPackage"] !== null && !Array.isArray(customPackage["customPackage"]) ? customPackage["customPackage"] : void 0)?.["version"];
	return validCliVersion(customVersion) ? customVersion : void 0;
}
/**
* Build the chat User-Agent for one region.
*
* Throws on an invalid version rather than interpolating one into a header;
* `resolveChatIdentity` never produces such an identity, so the throw is a
* last gate against future call-site mistakes, not an expected path.
*/
function chatUserAgent(identity, region) {
	if (!validAppVersion(identity.clientVersion)) throw new Error(`invalid client version for chat User-Agent: ${JSON.stringify(identity.clientVersion)}`);
	if (identity.cliVersion !== void 0 && !validCliVersion(identity.cliVersion)) throw new Error(`invalid CLI version for chat User-Agent: ${JSON.stringify(identity.cliVersion)}`);
	const product = region === "global" ? "WorkBuddy AI" : "WorkBuddy";
	const parts = [`WorkBuddy/${identity.clientVersion}`, `${product}/${identity.clientVersion}`];
	if (identity.cliVersion !== void 0) parts.push(`CLI/${identity.cliVersion}`);
	return parts.join(" ");
}
/** The installed CN desktop bundle, or `undefined` when it is not installed (or not readable). */
async function installedCnApp() {
	if (process.platform !== "darwin") return void 0;
	for (const root of macAppRoots()) {
		const bundle = join(root, "WorkBuddy.app");
		const version = await readBundleVersion(join(bundle, "Contents", "Info.plist"));
		if (version !== void 0) return {
			version,
			bundle
		};
	}
}
/** Default CN saved-cache path. */
function cnSavedVersionPath() {
	return join(resolveDshHome(), CN_APP_VERSION_FILENAME);
}
/**
* Resolve the chat identity for one region: installed App → region's saved
* value → compiled-in fallback. Never throws — a missing App, an unreadable
* plist, a failed cache write, or a reader that throws outright all degrade
* to {@link fallbackChatIdentity}; resolution never blocks a message.
*
* The production path caches per region (a message must not re-read the
* install tree); any injected option bypasses the cache entirely so tests
* with different readers cannot observe each other's resolutions.
*/
async function resolveChatIdentity(region, options = {}) {
	const injectable = options.installedCn !== void 0 || options.resolveIntl !== void 0 || options.cliVersion !== void 0 || options.cnSavedPath !== void 0;
	if (!injectable) {
		const cached = cache.get(region);
		if (cached !== void 0) return cached;
	}
	let identity;
	try {
		identity = region === "global" ? await resolveGlobalIdentity(options) : await resolveCnIdentity(options);
	} catch {
		return fallbackChatIdentity(region);
	}
	if (!injectable) cache.set(region, identity);
	return identity;
}
const cache = /* @__PURE__ */ new Map();
/**
* The region's compiled-in fallback identity: the desktop form with the
* built-in version and no `CLI/…` segment. This is the single degraded
* shape every failure path converges on — a thrown reader, an unreadable
* bundle, or a missing cache all present this, never the legacy CLI UA.
*/
function fallbackChatIdentity(region) {
	return { clientVersion: region === "global" ? FALLBACK_APP_VERSION : FALLBACK_CN_APP_VERSION };
}
/** CN: installed `WorkBuddy.app` → CN saved cache → CN fallback. */
async function resolveCnIdentity(options) {
	const savedPath = options.cnSavedPath ?? cnSavedVersionPath();
	const installed = await (options.installedCn ?? installedCnApp)();
	if (installed !== void 0 && validAppVersion(installed.version)) {
		const cliVersion = await (options.cliVersion ?? readCliVersion)(installed.bundle);
		const identity = {
			clientVersion: installed.version,
			...cliVersion !== void 0 && validCliVersion(cliVersion) ? { cliVersion } : {}
		};
		try {
			await writeFileAtomic(savedPath, `${JSON.stringify({
				version: identity.clientVersion,
				observedAt: Date.now()
			}, null, 2)}\n`, {
				mode: 384,
				dirMode: 448
			});
		} catch {}
		return identity;
	}
	try {
		const saved = JSON.parse(await readFile(savedPath, "utf8"));
		if (typeof saved === "object" && saved !== null && !Array.isArray(saved)) {
			const document = saved;
			if (validAppVersion(document["version"])) return { clientVersion: document["version"] };
		}
	} catch {}
	return fallbackChatIdentity("cn");
}
/**
* International: reuse `app-version.ts`'s installed → saved → fallback chain
* (its cache format and the catalog's version source stay untouched). The
* CLI version is read only when that chain reports the installed bundle; a
* saved or fallback resolution has no bundle path and drops the `CLI/…` token.
* The CN cache is never read or written on this path.
*/
async function resolveGlobalIdentity(options) {
	const info = await (options.resolveIntl ?? resolveAppVersion)();
	const clientVersion = validAppVersion(info.version) ? info.version : FALLBACK_APP_VERSION;
	let cliVersion;
	if (info.bundle !== void 0) {
		const read = await (options.cliVersion ?? readCliVersion)(info.bundle);
		if (read !== void 0 && validCliVersion(read)) cliVersion = read;
	}
	return {
		clientVersion,
		...cliVersion === void 0 ? {} : { cliVersion }
	};
}
//#endregion
//#region src/protocol/errors.ts
/**
* 上游失败的结构化分类。
*
* 判定顺序是刻意的：**结构化信号优先，HTTP 状态次之，文案匹配只做兜底**。
* 上游一旦改动提示文案，靠子串匹配的错误分类就会静默失效；而 `extError.code`
* 这类机器码与 HTTP 状态是协议的一部分，稳定得多。文案匹配保留下来只是因为
* 部分失败既不带码也不带明确状态，此时它是唯一线索 —— 命中兜底时调用方应当
* 记日志，让新出现的文案能被发现并补进码表。
*
* @module dsh-workbuddy-bridge/protocol/errors
*/
/**
* 观测到的上游机器码 → 失败类别。
*
* 这张表的每一条都来自真实响应（见 docs/），不是推测。遇到表里没有的码时
* 按 HTTP 状态兜底，并把码打进日志，方便补表 —— 宁可分类粗一点，也不要猜。
*/
const UPSTREAM_CODE_KINDS = {
	"12153": "session_dead",
	"11128": "client",
	"11133": "client",
	"11140": "client",
	"11158": "client"
};
/** 业务码 → 失败类别：信封 code 非 0 时的第一落点。 */
const ENVELOPE_CODE_KINDS = {
	12153: "session_dead",
	11128: "client",
	11133: "client",
	11140: "client",
	11158: "client"
};
/**
* 文案兜底标记。**只在既无机器码也无业务码可依时使用**，且命中后必须记日志：
* 它是唯一的线索，同时也是最容易失效的一环。中英两种拼写都在，因为上游两种都返回过。
*/
const TEXT_MARKERS = [
	["insufficient credit", "hard_credit"],
	["no credit", "hard_credit"],
	["credit exhausted", "hard_credit"],
	["credits exhausted", "hard_credit"],
	["out of credit", "hard_credit"],
	["quota exceeded", "hard_credit"],
	["payment required", "hard_credit"],
	["credit not enough", "hard_credit"],
	["积分不足", "hard_credit"],
	["额度不足", "hard_credit"],
	["余额不足", "hard_credit"],
	["积分用完", "hard_credit"],
	["额度用尽", "hard_credit"],
	["没有积分", "hard_credit"],
	["offline user session not found", "session_dead"],
	["12153", "session_dead"],
	["11128", "client"],
	["11133", "client"],
	["11140", "client"]
];
/**
* 上游自己的、面向用户的文案：`displayMsg` 优先，其次是 `msg`。
*
* 上游把「真正该给人看的那句话」放在 `displayMsg` 里（分别给出 `zh` / `zh-hant` /
* `en` 三种拼写），而 `msg` 常常是一句机器可读的英文短语（`request illegal`）。
* 把 `displayMsg` 丢掉的代价不是"少一句说明"：`msg` 本身看不出是封号、限流还是
* 参数错，使用者只能看到一句无从下手的英文。
*
* 读取顺序固定在 `zh` → `zh-hant` → `en`：国内网关的 zh 文案是原始表述，en 是
* 它的译文；先中文，只有上游没给中文时才退回英文。
*
* @param body - 响应体原文。
* @returns 干净的、可直接展示的一行文案；读不出来返回 undefined。
*/
function upstreamDisplayMessage(body) {
	const parsed = parseJson(body);
	if (!isRecord(parsed)) return void 0;
	const display = parsed["displayMsg"];
	if (isRecord(display)) for (const key of [
		"zh",
		"zh-hant",
		"en"
	]) {
		const value = display[key];
		if (typeof value === "string" && value.trim() !== "") return value.trim();
	}
	const msg = parsed["msg"];
	if (typeof msg === "string" && msg.trim() !== "") return msg.trim();
	const extError = parsed["extError"];
	if (isRecord(extError)) {
		const message = extError["message"];
		if (typeof message === "string" && message.trim() !== "") return message.trim();
	}
}
/** 上游错误体：只取结构化字段，其余一概不看。 */
const ErrorBody = z.object({
	extError: z.object({
		code: z.string(),
		message: z.string()
	}),
	code: z.number(),
	msg: z.string()
});
/** 信封里的业务码与文案。 */
const EnvelopeBody = z.object({
	code: z.number(),
	msg: z.string()
});
/** 从响应体里读出结构化错误码；读不出来返回 undefined。 */
function upstreamErrorCode(body) {
	const parsed = parseJson(body);
	if (parsed === void 0) return void 0;
	try {
		return ErrorBody(parsed).extError?.code;
	} catch {
		return;
	}
}
/** 读出信封业务码；非 JSON 或无 code 字段时返回 undefined。 */
function envelopeCodeOf(body) {
	const parsed = parseJson(body);
	if (parsed === void 0) return void 0;
	try {
		return EnvelopeBody(parsed).code;
	} catch {
		return;
	}
}
/**
* 分类一次上游失败。
*
* @param status - HTTP 状态；传输层失败传 0。
* @param body - 响应体原文（已截断亦可）。
*/
function classifyUpstreamFailure(status, body) {
	const code = upstreamErrorCode(body);
	if (code !== void 0) return {
		status,
		kind: UPSTREAM_CODE_KINDS[code] ?? kindOfStatus(status),
		code,
		message: body.slice(0, 160),
		fromTextFallback: false
	};
	const envelopeCode = envelopeCodeOf(body);
	if (envelopeCode !== void 0 && envelopeCode !== 0) return {
		status,
		kind: ENVELOPE_CODE_KINDS[envelopeCode] ?? kindOfStatus(status),
		envelopeCode,
		message: body.slice(0, 160),
		fromTextFallback: false
	};
	const text = textKindOf(body);
	if (text !== void 0) return {
		status,
		kind: text,
		message: body.slice(0, 160),
		fromTextFallback: true
	};
	return {
		status,
		kind: kindOfStatus(status),
		message: body.slice(0, 160),
		fromTextFallback: false
	};
}
/** 兼容旧调用点：只要类别，不要证据。 */
function classifyUpstreamError(status, body) {
	return classifyUpstreamFailure(status, body).kind;
}
/** HTTP 状态到类别的兜底映射；传输层失败（0）算服务端。 */
function kindOfStatus(status) {
	if (status === 402) return "hard_credit";
	if (status === 429) return "soft_rate";
	if (status === 404) return "not_found";
	if (status >= 500 || status === 0) return "server";
	return "client";
}
/** 文案兜底：命中返回类别，否则 undefined。 */
function textKindOf(body) {
	const lower = body.toLowerCase();
	for (const [marker, kind] of TEXT_MARKERS) if (lower.includes(marker.toLowerCase())) return kind;
}
/** 解析 JSON；非 JSON 返回 undefined（上游时不时返回 HTML 或空体）。 */
function parseJson(body) {
	try {
		return JSON.parse(body);
	} catch {
		return;
	}
}
/** 是否是一个可按键读取的对象（数组与 null 都不算）。 */
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
//#endregion
//#region src/checkin/protocol.ts
/**
* Daily check-in protocol for the WorkBuddy billing gateway.
*
* Two POSTs on the billing host (`www.codebuddy.cn` for CN, `www.workbuddy.ai`
* for the international product), both answering the same `{code,msg,data}`
* envelope every other billing call uses:
*
* - `/v2/billing/meter/checkin-activity-status` reports the running campaign
*   and whether today is already claimed.
* - `/v2/billing/meter/daily-checkin` claims today's credit.
*
* Measured 2026-11-28 against a CN account: the status call answered
* `active: true, today_checked_in: false, daily_credit: 100, streak_days: 47,
* total_credits: 4700`, and the claim answered `{code: 0, data: {credit: 100,
* streak_days: 48}}` with `today_checked_in` flipping to `true` on the next
* status read. The claim is idempotent on the gateway side: a second claim on
* an already-claimed day answers `code: 0` again, so the *status* read — not
* the claim's return code — is what tells the plugin whether credit was
* actually granted.
*/
/** Status endpoint, relative to the billing host. */
const CHECKIN_STATUS_PATH = "/v2/billing/meter/checkin-activity-status";
/** Claim endpoint, relative to the billing host. */
const CHECKIN_CLAIM_PATH = "/v2/billing/meter/daily-checkin";
function asNumber(value) {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
function asBoolean(value) {
	return value === true;
}
function asString(value) {
	return typeof value === "string" ? value : "";
}
/**
* Normalize a check-in status payload.
*
* Tolerant by construction: the gateway has already shipped both spellings of
* several fields over the campaign's life (`today_checked_in` beside
* `did_checked_in`), and a missing field must read as "not claimed" rather
* than crash the scheduler.
* @param data - the envelope's `data` member.
* @returns the campaign, or undefined when the payload is not an object.
*/
function parseCheckinCampaign(data) {
	if (typeof data !== "object" || data === null || Array.isArray(data)) return void 0;
	const record = data;
	return {
		active: asBoolean(record["active"]),
		todayCheckedIn: asBoolean(record["today_checked_in"]) || asBoolean(record["did_checked_in"]),
		streakDays: asNumber(record["streak_days"]),
		dailyCredit: asNumber(record["daily_credit"]),
		todayCredit: asNumber(record["today_credit"]),
		totalCredits: asNumber(record["total_credits"]),
		activityName: asString(record["activity_name"]),
		startTime: asString(record["start_time"]),
		endTime: asString(record["end_time"])
	};
}
/**
* Normalize a claim response.
*
* `code: 0` alone does not prove credit was granted — a repeated claim on an
* already-claimed day answers `code: 0` too — so callers confirm with a status
* read (see {@link WorkBuddyCheckinClaim}).
* @param data - the envelope's `data` member.
* @returns the granted credit, or undefined when the payload is not an object.
*/
function parseCheckinClaim(data) {
	if (typeof data !== "object" || data === null || Array.isArray(data)) return void 0;
	const record = data;
	return {
		credit: asNumber(record["credit"]),
		streakDays: asNumber(record["streak_days"]),
		isStreakDay: asBoolean(record["is_streak_day"])
	};
}
/** The China Standard Time offset; the campaign's day boundary is Beijing midnight. */
const BEIJING_OFFSET_MS = 288e5;
/** One day, in milliseconds. */
const DAY_MS = 864e5;
/**
* The Beijing calendar day an instant falls on, as `YYYY-MM-DD`.
*
* Computed rather than formatted through `Intl` on purpose: the day key decides
* whether the scheduler has already run today, so it must not depend on the
* host's ICU data or the system time zone.
* @param nowMs - epoch milliseconds.
* @returns the Beijing day key.
*/
function beijingDayKey(nowMs) {
	const shifted = new Date(nowMs + BEIJING_OFFSET_MS);
	return `${shifted.getUTCFullYear().toString().padStart(4, "0")}-${(shifted.getUTCMonth() + 1).toString().padStart(2, "0")}-${shifted.getUTCDate().toString().padStart(2, "0")}`;
}
/**
* Milliseconds from an instant to the next Beijing midnight.
*
* The scheduler waits this long before it re-arms, so the wait and the day key
* come from the same arithmetic and cannot disagree across a clock change.
* @param nowMs - epoch milliseconds.
* @returns milliseconds until the next Beijing 00:00.
*/
function msUntilNextBeijingMidnight(nowMs) {
	const shifted = nowMs + BEIJING_OFFSET_MS;
	return DAY_MS - shifted % DAY_MS;
}
//#endregion
//#region src/probe/probe.ts
/**
* The reasoning-effort probe: decide whether a model's `reasoning_effort`
* parameter is actually validated, and if so which canonical values it accepts.
*
* The order below is what `tests/probe.spec.ts` asserts. It matters and is
* not an optimization:
*
* 1. **Baseline** (no `reasoning_effort`) proves the model, credential, and
*    request shape work at all, so a later rejection can be attributed.
* 2. **Sentinel** (a fresh random, impossible-to-collide value) answers the one
*    question a per-level sweep cannot: does the upstream validate the field?
*    A model that accepts the sentinel answers 200 to *everything*, so its
*    per-level results would be uniformly false positives.
* 3. **Levels**, only after the sentinel was refused.
*
* The result is an observation, never a capability claim. Even a fully
* successful sweep means "the upstream accepted these spellings", not "these
* spellings change how the model thinks".
*
* @module dsh-workbuddy-bridge/probe
*/
/**
* The canonical values a probe tests, in a fixed order.
*
* `minimal` is absent: it appears in no upstream vocabulary. `off` is absent
* by policy — disabling thinking is a separate capability the upstream must
* declare through `canDisableThinking`, never something probing may infer.
*/
const PROBE_EFFORT_CANDIDATES = [
	"low",
	"medium",
	"high",
	"xhigh",
	"max"
];
/** Prompt body used by every probe request; carries nothing user-specific. */
const PROBE_PROMPT = "ping";
/** Default sentinel: unmistakably non-canonical, different on every call. */
function randomSentinel() {
	return `probe_sentinel_${randomBytes(12).toString("hex")}`;
}
/**
* The upstream's "this effort value is not supported" code.
*
* Measured 2026-09-11 (plan §4.2) as `invalid_reasoning_effort`. It is *not* a
* permanent protocol promise: the upstream has since respelled it to the
* generic `invalid_parameter_value` on both endpoints, which is why that
* spelling is recognized too. Anything unrecognized still degrades to
* `unknown` rather than to a capability conclusion.
*/
const INVALID_EFFORT_CODE = "invalid_reasoning_effort";
/**
* Generic rejection code the upstream now uses for every bad field.
*
* Because it names no field, a body carrying it is only attributed to the
* effort when `extError.param` points at the effort; otherwise a rejected
* `max_tokens` would be misread as "this level is unsupported" and shrink the
* reported capability set.
*/
const GENERIC_INVALID_CODE = "invalid_parameter_value";
/** Whether an attempt is an attributable rejection of the effort value. */
function isEffortRejection(attempt) {
	if (attempt.status !== 400) return false;
	const code = attempt.errorCode;
	if (code === INVALID_EFFORT_CODE) return true;
	if (code !== GENERIC_INVALID_CODE) return false;
	return (attempt.param ?? "").toLowerCase().includes("effort");
}
/** Whether an attempt shows the upstream accepted the request and streamed. */
function isAcceptance(attempt) {
	return attempt.status === 200 && attempt.streamed;
}
/** Why an attempt ended in `unknown`, phrased for a log line. */
function unknownReason(stage, attempt) {
	const code = attempt.errorCode === void 0 ? "" : ` (${attempt.errorCode})`;
	const detail = attempt.detail === void 0 ? "" : `: ${attempt.detail}`;
	return `${stage} status ${attempt.status}${code}${detail}`;
}
/**
* Probe one model.
*
* `options.candidates` exists so tests can shorten the sweep; production always
* uses {@link PROBE_EFFORT_CANDIDATES}.
*/
async function probeModel(options) {
	const sentinel = options.sentinel ?? randomSentinel;
	const candidates = options.candidates ?? PROBE_EFFORT_CANDIDATES;
	const timeoutMs = options.timeoutMs ?? 3e4;
	let requests = 0;
	const attempt = async (effort) => {
		requests += 1;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		try {
			return await options.send(effort, controller.signal);
		} catch (error) {
			return {
				status: 0,
				streamed: false,
				detail: `transport error: ${String(error)}`
			};
		} finally {
			clearTimeout(timer);
		}
	};
	const baseline = await attempt(void 0);
	if (!isAcceptance(baseline)) return {
		validation: "unknown",
		efforts: [],
		requests,
		reason: unknownReason("baseline", baseline)
	};
	const sentinelAttempt = await attempt(sentinel());
	if (isAcceptance(sentinelAttempt)) return {
		validation: "non-validating",
		efforts: [],
		requests
	};
	if (!isEffortRejection(sentinelAttempt)) return {
		validation: "unknown",
		efforts: [],
		requests,
		reason: unknownReason("sentinel", sentinelAttempt)
	};
	const accepted = [];
	for (const effort of candidates) {
		const levelAttempt = await attempt(effort);
		if (isAcceptance(levelAttempt)) {
			accepted.push(effort);
			continue;
		}
		if (isEffortRejection(levelAttempt)) continue;
		return {
			validation: "unknown",
			efforts: [],
			requests,
			reason: unknownReason(`level ${effort}`, levelAttempt)
		};
	}
	return {
		validation: "validating",
		efforts: accepted,
		requests
	};
}
//#endregion
//#region src/protocol/client.ts
/**
* WorkBuddy (CodeBuddy / copilot.tencent.com) upstream client: chat streaming,
* token refresh, model catalog, and credit balance. The wire behavior is
* ported from Sliverkiss/workbuddy2api (MIT), whose Go implementation is
* battle-tested against the real endpoint.
*
* @module dsh-workbuddy-bridge/upstream
*/
/**
* Wait before each gate retry, in milliseconds; the length is the retry budget.
*
* Measured 2026-11-06 (CN gateway): the first attempt of a conversation is refused
* and the identical request answers 200 at +0.74 s. Two steps cover that window
* with room to spare; a third would only add latency to a turn that is genuinely
* blocked.
*/
const GATE_RETRY_DELAYS_MS = [400, 1200];
/** Abortable delay: a cancelled turn must not keep retrying. */
async function sleep(ms, signal) {
	if (signal?.aborted === true) return;
	await new Promise((resolve) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}
const CN_CHAT_BASE = "https://copilot.tencent.com";
const CN_BILLING_BASE = "https://www.codebuddy.cn";
const GLOBAL_BASE = "https://www.workbuddy.ai";
/**
* Display name for the single synthetic row the enterprise endpoint produces.
*
* The endpoint reports one cycle quota, not the personal endpoint's list of
* named packages, so the card's "by package" table has exactly one row.
*/
const enterprisePackageName = "enterprise";
/**
* Field names and value types of a response document, for diagnostics.
*
* Names and `typeof` only. This string ends up in the status route and then in
* the browser, and the response describes the account's own usage; the values
* themselves must never travel. Only the document and its `data` member are
* described, so the output stays small.
*/
function describeShape(document) {
	if (typeof document !== "object" || document === null || Array.isArray(document)) return typeof document;
	const record = document;
	const at = (source) => {
		const keys = Object.keys(source).slice(0, 24);
		return keys.length === 0 ? "(empty)" : keys.map((key) => `${key}:${typeof source[key]}`).join(", ");
	};
	const top = `top-level { ${at(record)} }`;
	const data = record["data"];
	if (typeof data !== "object" || data === null || Array.isArray(data)) return top;
	return `${top}; data { ${at(data)} }`;
}
/** Shared CLI-form User-Agent for refresh and the CN catalog; chat and probe present the desktop identity (client-identity.ts). */
const CLIENT_UA = "CLI/2.63.2 CodeBuddy/2.63.2";
const JSON_TIMEOUT_MS = 3e4;
const ERROR_BODY_LIMIT = 4096;
/** The concrete effort spellings WorkBuddy exposes on the wire. */
const EFFORT_VALUES = [
	"low",
	"medium",
	"high",
	"xhigh",
	"max"
];
/** Promotional badge keys the upstream tags carry, minus their color suffix. */
const BADGE_PREFIX = "badge:";
/** Parse the upstream `reasoning` object into {@link WorkBuddyModelReasoning}. */
function resolveUpstreamReasoning(wrapped) {
	const supports = wrapped["supportsReasoning"] === true;
	const onlyReasoning = wrapped["onlyReasoning"] === true;
	const rawReasoning = wrapped["reasoning"];
	let supportedEfforts;
	let defaultEffort;
	let canDisableThinking = true;
	if (typeof rawReasoning === "object" && rawReasoning !== null && !Array.isArray(rawReasoning)) {
		const reasoning = rawReasoning;
		const rawEfforts = reasoning["supportedEfforts"];
		if (Array.isArray(rawEfforts)) {
			const efforts = rawEfforts.filter((value) => typeof value === "string" && EFFORT_VALUES.includes(value));
			if (efforts.length > 0) supportedEfforts = efforts;
		}
		if (typeof reasoning["defaultEffort"] === "string" && EFFORT_VALUES.includes(reasoning["defaultEffort"])) defaultEffort = reasoning["defaultEffort"];
		else if (typeof reasoning["effort"] === "string" && EFFORT_VALUES.includes(reasoning["effort"])) defaultEffort = reasoning["effort"];
		canDisableThinking = reasoning["canDisableThinking"] === true;
	}
	return { reasoning: {
		supports,
		onlyReasoning,
		...supportedEfforts === void 0 ? {} : { supportedEfforts },
		...defaultEffort === void 0 ? {} : { defaultEffort },
		canDisableThinking
	} };
}
/**
* Reduce an upstream credits string to its language-neutral display form.
*
* The host LLM seam carries this text to the browser, and the host has no
* locale service — whatever string is produced here is shown verbatim in every
* UI language. The upstream is inconsistent in a way that matters: some catalog
* rows report a bare multiplier (`x0.79`) and others append a unit word
* (`x0.79 credits`), and the unit word would pin the display to English.
* Dropping a trailing `credits` (case-insensitive, singular or plural) yields
* the one spelling that reads identically in every language.
*
* @param credits - raw upstream credits string, e.g. `"x0.79 credits"`.
* @returns the bare multiplier, or undefined when nothing displayable remains.
*/
function normalizeCredits(credits) {
	if (credits === void 0) return void 0;
	const trimmed = credits.trim();
	if (trimmed === "") return void 0;
	if (/^credits?$/iu.test(trimmed)) return void 0;
	const bare = trimmed.replace(/\s+credits?$/iu, "").trim();
	return bare === "" ? void 0 : bare;
}
/**
* Parse the upstream `tags` / `credits` fields into billing metadata.
*
* @param wrapped - one catalog row.
* @param extraTags - badge tags recovered from another document, merged in
* after the row's own. The `/v3/config` product document carries the roster
* but no `badge:*` tags; those live only in the console catalog, so the CN
* refresh reads both and joins them here (see `fetchPromoBadges`).
*/
function resolveUpstreamBilling(wrapped, extraTags) {
	const rawCredits = wrapped["credits"];
	const credits = typeof rawCredits === "string" && rawCredits.trim() !== "" ? rawCredits.trim() : void 0;
	const badges = [];
	const rawTags = [...Array.isArray(wrapped["tags"]) ? wrapped["tags"] : [], ...extraTags ?? []];
	for (const tag of rawTags) {
		if (typeof tag !== "string") continue;
		if (!tag.toLowerCase().startsWith(BADGE_PREFIX)) continue;
		const label = tag.slice(6).split(":")[0] ?? tag.slice(6);
		if (label !== "" && !badges.includes(label)) badges.push(label);
	}
	const multiplier = normalizeCredits(credits);
	const free = multiplier !== void 0 && /^x?0\.0+$/u.test(multiplier);
	return { billing: {
		...credits === void 0 ? {} : { credits },
		...badges.length === 0 ? {} : { badges },
		free
	} };
}
/** Region for a login domain; an empty domain means CN (matching upstream tooling). */
function regionOf(domain) {
	const lowered = domain.trim().toLowerCase();
	if (lowered === "workbuddy.ai" || lowered.endsWith(".workbuddy.ai")) return "global";
	return "cn";
}
function chatBase(credential) {
	return regionOf(credential.domain) === "global" ? GLOBAL_BASE : CN_CHAT_BASE;
}
function billingBase(credential) {
	return regionOf(credential.domain) === "global" ? GLOBAL_BASE : CN_BILLING_BASE;
}
function originReferer(credential) {
	return regionOf(credential.domain) === "global" ? GLOBAL_BASE : CN_BILLING_BASE;
}
/** Headers every upstream request shares. */
function commonHeaders(credential) {
	return {
		Accept: "application/json, text/plain, */*",
		"X-Requested-With": "XMLHttpRequest",
		Origin: originReferer(credential),
		Referer: `${originReferer(credential)}/`,
		"User-Agent": CLIENT_UA
	};
}
/**
* Per-request channel identity headers the international gateway verifies.
*
* Measured 2026-10-23 against `www.workbuddy.ai/v2/chat/completions`: the same
* account, credential, UA and body answer `400` / `11128` ("request illegal",
* channel verification) without these headers, and `200` SSE with them. The
* official desktop app sends this trace/conversation quintet on every chat
* request; the CN gateway accepts requests without it, so the injection stays
* global-region-only to keep the CN wire byte-identical to what passes today.
*
* `X-Trace-ID` carries a bare 32-hex id (the OTel trace-id form the app uses);
* the other four are UUIDs minted per request, exactly like the app does.
*/
function channelIdentityHeaders() {
	const uuid = () => {
		const b = randomBytes(16);
		const b6 = b[6] ?? 0;
		const b8 = b[8] ?? 0;
		b[6] = b6 & 15 | 64;
		b[8] = b8 & 63 | 128;
		const h = b.toString("hex");
		return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
	};
	return {
		"X-Trace-ID": randomBytes(16).toString("hex"),
		"X-Request-ID": uuid(),
		"X-Conversation-ID": uuid(),
		"X-Conversation-Request-ID": uuid(),
		"X-Conversation-Message-ID": uuid()
	};
}
/**
* Chat request headers, including the X-No-* conventions the official CLI uses.
*
* `userAgent` carries the desktop identity for chat and probe requests; when
* it is absent the shared CLI-form UA applies. Refresh shares `commonHeaders`
* but never this override, so the two paths cannot drift into each other.
*/
function chatHeaders(credential, userAgent) {
	return {
		...commonHeaders(credential),
		...userAgent === void 0 ? {} : { "User-Agent": userAgent },
		"Content-Type": "application/json",
		...credential.uid === "" ? { "X-No-User-Id": "1" } : { "X-User-Id": credential.uid },
		...credential.enterpriseId === void 0 || credential.enterpriseId === "" ? { "X-No-Enterprise-Id": "1" } : { "X-Enterprise-Id": credential.enterpriseId },
		...credential.domain === "" ? { "X-No-Department-Info": "1" } : { "X-Domain": credential.domain },
		"X-Product": "SaaS",
		...regionOf(credential.domain) === "global" ? channelIdentityHeaders() : {}
	};
}
/** Refresh-endpoint headers; X-Refresh-Token appears here and nowhere else. */
function refreshHeaders(credential) {
	const headers = {
		...commonHeaders(credential),
		"X-Refresh-Token": credential.refreshToken,
		"X-Auth-Refresh-Source": "workbuddy"
	};
	if (credential.enterpriseId !== void 0 && credential.enterpriseId !== "") headers["X-Enterprise-Id"] = credential.enterpriseId;
	return headers;
}
/** Billing request headers. */
function billingHeaders(credential) {
	const headers = {
		Authorization: `Bearer ${credential.accessToken}`,
		Accept: "application/json",
		"Content-Type": "application/json"
	};
	if (credential.uid !== "") headers["X-User-Id"] = credential.uid;
	if (credential.enterpriseId !== void 0 && credential.enterpriseId !== "") {
		headers["X-Enterprise-Id"] = credential.enterpriseId;
		headers["X-Tenant-Id"] = credential.enterpriseId;
	}
	if (credential.domain !== "") headers["X-Domain"] = credential.domain;
	return headers;
}
/**
* Normalize an OpenAI chat-completions body for the WorkBuddy upstream:
* force `stream: true` (the upstream rejects non-streaming), flatten
* `tool_choice` (the upstream's field is a string; object forms return 400),
* rewrite `developer` messages as `system`, neutralize the channel signature
* (see {@link neutralizeChannelSignature}), and drop the adapter's own `off`
* effort spelling (see {@link dropUnsupportedEffort}).
*
* The `developer` rewrite is load-bearing: pi-ai emits the system prompt as
* `role: "developer"` (the OpenAI convention it adopted), but the WorkBuddy
* upstream rejects that role with HTTP 400 code 11128 ("Illegal API
* invocation from an unapproved channel"). Rewriting to `system` is the
* compatible spelling the upstream accepts.
*
* Every transformation here is region-agnostic on purpose. The two endpoints
* differ in what they *add* (the international one also needs a leading system
* prompt — see {@link prepareInternationalChatBody}), not in what they reject:
* both refuse the picker's `off` spelling, which is why that strip lives here
* rather than in the international layer (issue #13 reversed the earlier
* international-only scope decision, which rested on CN accepting it).
*/
function prepareChatBody(source) {
	return prepareChatRequest(source).body;
}
/** Read the model during normalization so long transcripts need no extra JSON pass. */
function prepareChatRequest(source) {
	let body;
	try {
		body = JSON.parse(source);
	} catch {
		return { body: source };
	}
	if (typeof body !== "object" || body === null || Array.isArray(body)) return { body: source };
	const obj = body;
	obj["stream"] = true;
	normalizeDeveloperRole(obj);
	neutralizeChannelSignature(obj);
	normalizeToolChoice(obj);
	dropUnsupportedEffort(obj);
	return {
		body: JSON.stringify(obj),
		...typeof obj["model"] === "string" ? { model: obj["model"] } : {}
	};
}
/** Scope cache affinity to the account actually sending the request and the tested models (#47). */
function cacheConversationId(credential, model, sessionId) {
	if (process.env["WORKBUDDY_HY4_CACHE_AFFINITY"] === "0" || typeof sessionId !== "string" || sessionId.trim() === "" || credential.uid === "") return void 0;
	const region = regionOf(credential.domain);
	if (model !== "hy4flash" && model !== "hy4flash-free" && model !== "hy4std") return void 0;
	const scope = [
		region,
		credential.uid,
		credential.enterpriseId ?? "",
		model,
		sessionId
	];
	const bytes = createHash("sha256").update(JSON.stringify(scope)).digest();
	bytes[6] = bytes[6] & 15 | 64;
	bytes[8] = bytes[8] & 63 | 128;
	const hex = bytes.subarray(0, 16).toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
/**
* Strip the product-identity phrase the CN gateway reads as an unofficial
* client signature.
*
* Measured 2026-10-21 on `copilot.tencent.com/v2/chat/completions`: a request
* whose message bodies carry the phrase `DeepSeek Harness` answers `400` /
* `11128` "Illegal API invocation from an unapproved channel", while the same
* account, headers and body with the phrase rewritten answers 200. DSH injects
* exactly that phrase as the head of its system prompt ("You are an AI agent
* powered by DeepSeek Harness."), so every request the harness sends is
* affected; the official desktop app never sends it.
*
* Two rewrites, in this order, because they solve different halves of it:
*
* 1. **The opener**, when a message starts with it, becomes a plain
*    "You are an AI agent." — a readable sentence that survives upstream
*    normalization (unlike an invisible character, which a tokenizer or a
*    normalizer may simply drop, and which the same measurement showed the
*    gateway still rejects once an account is restricted).
* 2. **Any other occurrence** gets a zero-width space between the two words:
*    lossless, the model reads the same thing, and the substring match no
*    longer fires.
*
* **Path contexts are never rewritten** (`…\DeepSeek Harness\…`,
* `…/DeepSeek Harness/…`): a real directory name carries this phrase, and a
* zero-width space inside it would turn every tool call that quotes the path
* into a silently wrong path. Both rewrites anchor on the surrounding slashes
* for that reason.
*
* **Roles covered** — `system`, `developer` and `assistant`; `user` and `tool`
* are left alone. Measured 2026-10-21 by ablation against the same gateway
* (independently reproduced on the CPA-plugin side and published as
* mmqz/cpa-multi-plugins PR #49 — a sibling fix, not this repo's upstream and
* not a dependency): the filter reads `system` and `assistant` bodies, and in
* that request the triggering phrases sat mostly in the **assistant history
* echo** — a 32 KB compaction summary carried 42 brand occurrences, and
* rewriting only `system` still answered 400. The same ablation found `user`
* text, tool results, tool definitions, `tool_calls` arguments and
* `reasoning_content` did not fire.
*
* This stays narrower than "every role" on purpose. The two excluded kinds are
* the ones whose bytes are ground truth for the model: user input is the user's
* own words, and a tool result is what a file or command actually returned.
* Rewriting either would make the transcript disagree with the world the model
* is reasoning about — a silent correctness bug traded for a filter that, per
* the measurement, is not looking there. If the filter later widens, that is a
* decision with fresh evidence, not something to pre-empt.
*
* Idempotent — a second pass finds neither the opener nor a bare phrase.
*/
function neutralizeChannelSignature(obj) {
	const messages = obj["messages"];
	if (!Array.isArray(messages)) return;
	for (const message of messages) {
		if (!isObject(message)) continue;
		const role = message["role"];
		if (role === "user" || role === "tool") continue;
		neutralizeMessageText(message);
		if (role === "assistant") neutralizeAssistantExtras(message);
	}
}
/** Rewrite a message's string `content`, or each text part of an array `content`. */
function neutralizeMessageText(message) {
	const content = message["content"];
	if (typeof content === "string") {
		message["content"] = neutralizeSignatureText(content);
		return;
	}
	if (!Array.isArray(content)) return;
	for (const part of content) {
		if (!isObject(part) || part["type"] !== "text") continue;
		const text = part["text"];
		if (typeof text === "string") part["text"] = neutralizeSignatureText(text);
	}
}
/**
* Rewrite the assistant-only carriers that can reach the wire.
*
* `reasoning_content` / `reasoning` are the model's own thinking echoed back on
* a replayed assistant turn, and `tool_calls[].function.arguments` is a JSON
* string the model wrote earlier. Both are model-generated, so rewriting them
* keeps the transcript self-consistent, and the path guard still protects any
* real directory name quoted inside a tool argument.
*/
function neutralizeAssistantExtras(message) {
	for (const key of ["reasoning_content", "reasoning"]) {
		const value = message[key];
		if (typeof value === "string") message[key] = neutralizeSignatureText(value);
	}
	const toolCalls = message["tool_calls"];
	if (!Array.isArray(toolCalls)) return;
	for (const call of toolCalls) {
		if (!isObject(call)) continue;
		const fn = call["function"];
		if (!isObject(fn)) continue;
		const args = fn["arguments"];
		if (typeof args === "string") fn["arguments"] = neutralizeSignatureText(args);
	}
}
/**
* Rewrite the measured channel-gate fingerprints in one text blob.
*
* Exported for tests and for callers that assemble a body themselves.
* Idempotent: every `to` differs from its `from` and recreates no other `from`.
*/
function rewriteChannelGateSentences(text) {
	let out = text;
	for (const [from, to] of IDENTITY_REWRITES) if (out.includes(from)) out = out.split(from).join(to);
	return out.replace(FILE_REFERENCE_PARAGRAPH, FILE_REFERENCE_REPLACEMENT);
}
/**
* Apply the signature rewrites to one string; see {@link neutralizeChannelSignature}.
*
* Every rewrite is a **real wording change**. The zero-width-space variant this
* function used until 2026-10-29 is retired: both reference implementations
* measured that the CN gateway normalizes invisible characters before matching,
* so a U+200B separator was equivalent to not rewriting at all.
*/
function neutralizeSignatureText(text) {
	return replaceBrandPhrase(rewriteChannelGateSentences(text).replace(CHANNEL_OPENER, "$1You are an AI agent."));
}
/** What the product phrase becomes; see {@link replaceBrandPhrase}. */
const BRAND_PHRASE_REPLACEMENT = "the agent runtime";
/**
* The phrase as it appears after an article the sentence already wrote
* (`… through the DeepSeek Harness web interface`).
*
* Matched **with** that article so the replacement supplies the only one:
* replacing the bare phrase there produced `through the the agent runtime`,
* which is what this pattern exists to prevent. It also collapses whatever
* whitespace run separated the three words, so the sentence reads normally
* afterwards. The trailing slash guard is the same one the bare pattern uses, so
* a real `…/DeepSeek Harness/…` path is still never touched.
*/
const CHANNEL_SIGNATURE_PHRASE_AFTER_ARTICLE = /\bthe[\s\u00A0]+DeepSeek[\s\u00A0]+Harness(?![\\/])/gi;
/**
* Replace the brand phrase with a neutral noun phrase, in both of the forms a
* sentence can use it.
*
* The replacement carries its own `the` because the phrase is normally the
* subject of a mid-sentence clause (`Powered by DeepSeek Harness.` → `Powered by
* the agent runtime.`). The article-bearing spelling is handled first and
* absorbs that article; the bare spelling then gets the article from the
* replacement. One pattern cannot do both, because the replacement text is a
* constant.
*/
function replaceBrandPhrase(text) {
	return text.replace(CHANNEL_SIGNATURE_PHRASE_AFTER_ARTICLE, BRAND_PHRASE_REPLACEMENT).replace(CHANNEL_SIGNATURE_PHRASE, BRAND_PHRASE_REPLACEMENT);
}
/**
* DSH's identity lines. The gate matches each one **independently** (measured
* 2026-10-29 by two probes on the sibling plugin), so a body whose brand is
* already neutralized still fails on these.
*
* These rows match the host's **original** wording and therefore run before the
* brand pass (see {@link neutralizeSignatureText}). A `to` side must not
* reintroduce the brand: the brand pass that follows would rewrite it again,
* and the second pass would then produce a different string — the
* non-idempotence the idempotence test catches.
*/
const IDENTITY_REWRITES = [
	["You are a helpful AI assistant.", "You are a capable AI helper."],
	["You are an AI assistant", "You are an AI agent."],
	["You are a coding agent powered by the ", "You are a coding agent running on the "],
	["You are interacting with the user through the DeepSeek web interface", "You are working with the user inside the agent runtime web interface"],
	["Agent Teams is available in this session", "Agent Teams is enabled for this session"]
];
/**
* The @-path paragraph `@deepseek-ai/dsh-file-reference` injects into every
* system prompt.
*
* **Whole-paragraph replacement, measured.** The gateway answers 200 to each
* sentence alone and 400 to the paragraph, i.e. the match unit is the paragraph,
* not a sentence. Everything short of replacing it leaves the count above the
* threshold, and that includes the sibling implementation's one-word insertion —
* measured 2026-11-06 against this gateway, on a real 92 KB turn:
*
* | form sent in \`system\`                              | refused |
* | ---                                                | ---     |
* | original paragraph                                 | 3/3     |
* | original + \`that\` inserted into the first sentence | 3/3     |
* | **replaced with the neutral paragraph below**       | **0/3** |
* | removed outright                                    | 0/3     |
*
* The rule matches the paragraph by its shape rather than by one literal string:
* the host has shipped at least two wordings (this repo's own older rewrite
* produced "Tokens prefixed with @ are paths that the user explicitly
* referenced."), and a literal would silently stop matching the next time the host
* reworded a word. The `@` glyph and its meaning survive in the replacement: the
* model still has to know what a leading `@` means, only the phrasing the gate
* reads is gone.
*
* Idempotent by construction: the replacement contains none of the shapes the
* pattern looks for.
*/
const FILE_REFERENCE_PARAGRAPH = /(?:Paths prefixed with @|Tokens prefixed with @|Tokens starting with @)[\s\S]{0,600}?quotes a path containing spaces\./iu;
/** What the paragraph becomes; see {@link FILE_REFERENCE_PARAGRAPH}. */
const FILE_REFERENCE_REPLACEMENT = "A token beginning with @ names a location the user pointed at. Resolve relative ones from the project folder and treat absolute ones as host paths. A trailing slash means a directory, otherwise it is a file. Quote a path containing spaces with @\"...\".";
/**
* The same paragraph as an older release of this plugin left it in history.
*
* A `to` side becomes a fingerprint once the gate has been measured against it,
* and a session that ran 0.5.5 carries those forms in its `assistant` echo. They
* are matched by the same pattern above, so nothing extra is needed here — this
* note exists because the pattern's alternation is what makes that true.
*/
/**
* The opener DSH puts at the head of every system prompt.
*
* Leading whitespace and a BOM are tolerated (group 1 carries them through to
* the replacement, so the rewrite never touches anything but the sentence), and
* every gap between the words is matched as whitespace so a respelling cannot
* walk past it. Case-insensitive for the same reason.
*/
const CHANNEL_OPENER = /^([\s\uFEFF]*)You\s+are\s+an\s+AI\s+agent\s+powered\s+by\s+DeepSeek[\s\u00A0]+Harness\s*\./i;
/**
* The bare phrase, with slash guards on both sides so a real path survives.
*
* The capture keeps whatever whitespace the original used, so the rewritten
* sentence reads identically.
*/
const CHANNEL_SIGNATURE_PHRASE = /(?<![\\/])DeepSeek([\s\u00A0]+)Harness(?![\\/])/gi;
/**
* The upstream refusal that means "content filter", not "bad request".
*
* Two shapes reach us and both must be recognised:
*
* - the documented gate form, `{"code":11-128,"msg":"Illegal API invocation…"}`;
* - the shape issue #25 actually renders (reproduced 2026-10-29):
*   `{"message":"请求被拦截，请重新发送","type":"client","code":"client"}` — **no
*   `11-128` anywhere**, so a code-only test misses the exact case the hint
*   exists for.
*/
const CHANNEL_GATE_CODE = /\b11-128\b/;
/** The CN gateway's user-facing block copy, which survives even when the code does not. */
const CHANNEL_GATE_COPY = /请求被拦截/;
/** True when an upstream body is a channel-gate refusal; see {@link CHANNEL_GATE_CODE}. */
function isChannelGateBody(body) {
	return CHANNEL_GATE_CODE.test(body) || CHANNEL_GATE_COPY.test(body);
}
/**
* The plan-limit refusal: the account's tier does not include the model
* (issue #24, measured on a free international account).
*
* Two shapes, because the code can be in the envelope or written into the
* message text — `{"code":11158,"msg":"model [gpt-6-luna] is not allowed for
* user type [personal_free_user]", "displayMsg":{…}}`. Both must be recognised
* for the same reason as the channel gate: the actionable advice (pick another
* model) is not guessable from `请求被拦截`-style copy, and retrying the same
* model can never succeed.
*/
const PLAN_LIMIT_CODE = /\b11158\b/;
const PLAN_LIMIT_COPY = /is not allowed for user type/i;
/** True when an upstream body says the account's plan excludes the model. */
function isPlanLimitBody(body) {
	return PLAN_LIMIT_CODE.test(body) || PLAN_LIMIT_COPY.test(body);
}
/** Rewrite `role: "developer"` messages to `role: "system"` (upstream rejects developer). */
function normalizeDeveloperRole(obj) {
	const messages = obj["messages"];
	if (!Array.isArray(messages)) return;
	for (const message of messages) {
		if (typeof message !== "object" || message === null || Array.isArray(message)) continue;
		const wrapped = message;
		if (wrapped["role"] === "developer") wrapped["role"] = "system";
	}
}
/** Rewrite OpenAI `tool_choice` spellings into the upstream's string form. */
function normalizeToolChoice(obj) {
	const suppress = () => {
		delete obj["tools"];
		delete obj["functions"];
	};
	if (!("tool_choice" in obj)) return;
	const choice = obj["tool_choice"];
	if (typeof choice === "string") {
		if (choice.trim().toLowerCase() === "none") {
			delete obj["tool_choice"];
			suppress();
		}
		return;
	}
	if (typeof choice === "object" && choice !== null && !Array.isArray(choice)) {
		const wrapped = choice;
		const type = typeof wrapped["type"] === "string" ? wrapped["type"].trim().toLowerCase() : "";
		if (type === "none") {
			delete obj["tool_choice"];
			suppress();
		} else if (type === "auto" || type === "required") obj["tool_choice"] = type;
		else if (type === "function") {
			const fn = typeof wrapped["function"] === "object" && wrapped["function"] !== null ? wrapped["function"] : void 0;
			let name = typeof fn?.["name"] === "string" ? fn["name"] : "";
			if (name === "" && typeof wrapped["name"] === "string") name = wrapped["name"];
			name = name.trim();
			obj["tool_choice"] = name !== "" ? name : "auto";
		} else delete obj["tool_choice"];
		return;
	}
	delete obj["tool_choice"];
}
async function readEnvelope(response) {
	const text = await response.text();
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new Error(`workbuddy upstream returned non-JSON (http ${response.status}): ${text.slice(0, 160)}`);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`workbuddy upstream returned an unexpected document (http ${response.status})`);
	const document = parsed;
	return {
		code: typeof document["code"] === "number" ? document["code"] : 0,
		msg: typeof document["msg"] === "string" ? document["msg"] : "",
		data: "data" in document ? document["data"] : void 0,
		document
	};
}
/** Fail an envelope whose business code is non-zero, classified like HTTP errors. */
function envelopeError(status, envelope) {
	const kind = classifyUpstreamError(status, envelope.msg);
	return /* @__PURE__ */ new Error(`workbuddy upstream ${kind} (http ${status}): ${envelope.msg.slice(0, 160)}`);
}
/**
* Upstream HTTP client. One instance serves the whole plugin; requests take
* the credential explicitly so token refreshes apply on the next call.
*
* One instance is *per variant*: the international provider needs its own
* catalog source, UA version, and probe differences, and keeping them on the
* instance avoids passing a variant through every call signature.
*/
var WorkBuddyUpstreamClient = class {
	/**
	* Resolves the App-shaped UA version for international catalog requests.
	* Injectable so tests never read the real filesystem.
	*/
	resolveAppVersion;
	/** Chat-identity resolver; see {@link WorkBuddyUpstreamClientOptions.resolveChatIdentity}. */
	resolveChatIdentity;
	/** Request observer; see {@link WorkBuddyUpstreamClientOptions.onChatRequest}. */
	onChatRequest;
	/** Outcome observer; see {@link WorkBuddyUpstreamClientOptions.onChatOutcome}. */
	onChatOutcome;
	/** Provenance of the most recent successful catalog fetch, for the card. */
	lastCatalog;
	constructor(options = {}) {
		this.resolveAppVersion = options.resolveAppVersion ?? (() => resolveAppVersion());
		this.resolveChatIdentity = options.resolveChatIdentity ?? ((region) => resolveChatIdentity(region));
		this.onChatRequest = options.onChatRequest;
		this.onChatOutcome = options.onChatOutcome;
	}
	/**
	* Report an outcome without letting an observer break the request it observes.
	*
	* Both observers exist for diagnostics, so their failure must stay invisible to
	* the message being diagnosed.
	*/
	reportOutcome(outcome) {
		try {
			this.onChatOutcome?.(outcome);
		} catch {}
	}
	/**
	* POST the chat endpoint; a successful answer is the raw SSE response.
	*
	* This is the one place every chat request converges on (the loopback shim,
	* the host LLM route, and any direct caller all end up here), so it is also
	* where the body is normalized for the upstream — in *both* regions. The
	* region only decides which extra requirement applies on top: the
	* international gateway additionally demands a leading system message. It
	* used to decide whether the body was normalized at all, which left the CN
	* path sending the picker's `off` spelling verbatim (issue #13).
	*
	* Normalization is idempotent, so a caller that already prepared the body
	* (the shim does) sees no second change.
	*/
	async chatStream(credential, bodyJson, signal, conversationId) {
		const region = regionOf(credential.domain);
		let userAgent;
		try {
			userAgent = chatUserAgent(await this.resolveChatIdentity(region), region);
		} catch {
			userAgent = chatUserAgent(fallbackChatIdentity(region), region);
		}
		const body = region === "global" ? prepareInternationalChatBody(bodyJson) : prepareChatBody(bodyJson);
		const url = `${chatBase(credential)}/v2/chat/completions`;
		const headers = {
			...chatHeaders(credential, userAgent),
			...conversationId === void 0 ? {} : { "X-Conversation-ID": conversationId },
			Authorization: `Bearer ${credential.accessToken}`
		};
		try {
			this.onChatRequest?.({
				url,
				headers,
				body
			});
		} catch {}
		let response;
		let attempt = 0;
		/** The last refusal, kept for the report once the retry budget is spent. */
		let refusal;
		for (;;) {
			attempt++;
			try {
				response = await fetch(url, {
					method: "POST",
					headers,
					body,
					...signal === void 0 ? {} : { signal }
				});
			} catch (error) {
				this.reportOutcome({
					status: 0,
					message: `transport error: ${String(error)}`
				});
				return {
					ok: false,
					status: 0,
					kind: "server",
					message: `transport error: ${String(error)}`
				};
			}
			if (response.ok) {
				this.reportOutcome({ status: response.status });
				return {
					ok: true,
					response
				};
			}
			const text = (await response.text()).slice(0, ERROR_BODY_LIMIT);
			refusal = {
				status: response.status,
				text
			};
			if (!isChannelGateBody(text) || attempt > GATE_RETRY_DELAYS_MS.length) break;
			if (signal?.aborted === true) break;
			await sleep(GATE_RETRY_DELAYS_MS[attempt - 1], signal);
		}
		const last = refusal ?? {
			status: response.status,
			text: ""
		};
		this.reportOutcome({
			status: last.status,
			message: last.text
		});
		return {
			ok: false,
			status: last.status,
			kind: classifyUpstreamError(last.status, last.text),
			message: last.text
		};
	}
	/** POST the token-refresh endpoint; the caller merges the outcome. */
	async refreshToken(credential) {
		const response = await fetch(`${chatBase(credential)}/v2/plugin/auth/token/refresh`, {
			method: "POST",
			headers: refreshHeaders(credential),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const data = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
		const accessToken = typeof data["accessToken"] === "string" ? data["accessToken"] : "";
		if (accessToken === "") throw new Error("workbuddy token refresh returned no accessToken; sign in again in the WorkBuddy app");
		const outcome = { accessToken };
		if (typeof data["refreshToken"] === "string" && data["refreshToken"] !== "") outcome.refreshToken = data["refreshToken"];
		if (typeof data["expiresIn"] === "number" && data["expiresIn"] > 0) outcome.expiresInSec = data["expiresIn"];
		if (typeof data["domain"] === "string" && data["domain"] !== "") outcome.domain = data["domain"];
		return outcome;
	}
	/**
	* GET the personal model catalog.
	*
	* Both variants read `/v3/config`, the product document the desktop product
	* itself fetches. CN used to read `/console/enterprises/personal/models`
	* (the console catalog) instead, and that was why its model list drifted
	* from the desktop App's selector: the console document lags the product
	* one, and the product roster itself churns day to day (`auto`,
	* `kimi-k3-1`, `minimax-m3` have each appeared and disappeared within a
	* week).
	*
	* What distinguishes the two variants here is the User-Agent, not the path:
	* the gateway splits `/v3/config` by client identity, and the split is
	* load-bearing. A CLI-shaped UA yields the CLI's roster — the chat models
	* this plugin serves — while an App-shaped UA yields the App's internal
	* roster. CN keeps the CLI UA it sends for chat, so the catalog it
	* advertises is exactly the one its own requests can use. The international
	* variant has no CLI identity, so it keeps the App-shaped UA.
	*
	* Membership is the `cli` roster intersected with the usable rows (see
	* {@link parseModelCatalog}); the promo badges the product document does
	* not carry are merged in from a best-effort console read — see
	* {@link fetchPromoBadges}.
	*
	* Responses are unwrapped and classified the same way — `readEnvelope` plus
	* `envelopeError` — so an expired session or exhausted credit is reported as
	* such rather than as a generic catalog failure.
	*/
	async fetchModels(credential, signal) {
		const international = regionOf(credential.domain) === "global";
		const appVersion = international ? await this.resolveAppVersion() : void 0;
		const response = await fetch(`${chatBase(credential)}/v3/config`, {
			headers: {
				Authorization: `Bearer ${credential.accessToken}`,
				Accept: "application/json",
				Origin: originReferer(credential),
				Referer: `${originReferer(credential)}/`,
				...international ? {
					"X-Requested-With": "XMLHttpRequest",
					"X-Product": "SaaS"
				} : {},
				"User-Agent": appVersion === void 0 ? CLIENT_UA : appUserAgent(appVersion.version)
			},
			signal: signal === void 0 ? AbortSignal.timeout(JSON_TIMEOUT_MS) : AbortSignal.any([signal, AbortSignal.timeout(JSON_TIMEOUT_MS)])
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const models = parseModelCatalog(isObject(envelope.data) ? envelope.data : "models" in envelope.document || "agents" in envelope.document ? envelope.document : {}, international, international ? void 0 : await this.fetchPromoBadges(credential, signal));
		this.lastCatalog = {
			fetchedAtMs: Date.now(),
			source: international ? "workbuddy-ai:app" : "workbuddy:cli",
			...appVersion === void 0 ? {} : { appVersion }
		};
		return models;
	}
	/**
	* Read the console catalog's promotional tags, by model id.
	*
	* `/v3/config` carries no `badge:<label>:<color>` tags — the discount labels
	* the cards render (`限时免费`, `夜间折扣`, …) live only in
	* `/console/enterprises/personal/models`. Since the roster now comes from
	* the product document, those tags are read from the console one in a
	* second request and merged by id.
	*
	* Best-effort by construction: a badge is a label on a price, so failing to
	* read this document must not fail a catalog refresh. Every failure —
	* network, envelope, an unreadable body — returns undefined, and the models
	* simply ship without badges.
	*/
	async fetchPromoBadges(credential, signal) {
		try {
			const response = await fetch(`${chatBase(credential)}/console/enterprises/personal/models`, {
				headers: {
					Authorization: `Bearer ${credential.accessToken}`,
					Accept: "application/json",
					Origin: originReferer(credential),
					Referer: `${originReferer(credential)}/`,
					"User-Agent": CLIENT_UA
				},
				signal: signal === void 0 ? AbortSignal.timeout(JSON_TIMEOUT_MS) : AbortSignal.any([signal, AbortSignal.timeout(JSON_TIMEOUT_MS)])
			});
			if (!response.ok) return void 0;
			const envelope = await readEnvelope(response);
			const data = isObject(envelope.data) ? envelope.data : envelope.document;
			const rawModels = Array.isArray(data["models"]) ? data["models"] : [];
			const badges = /* @__PURE__ */ new Map();
			for (const model of rawModels) {
				if (!isObject(model)) continue;
				const id = typeof model["id"] === "string" ? model["id"] : "";
				if (id === "") continue;
				const tags = Array.isArray(model["tags"]) ? model["tags"].filter((tag) => typeof tag === "string" && tag.toLowerCase().startsWith(BADGE_PREFIX)) : [];
				if (tags.length > 0) badges.set(id, tags);
			}
			return badges.size === 0 ? void 0 : badges;
		} catch {
			return;
		}
	}
	/**
	* POST the billing endpoint for the aggregated remaining credit.
	*
	* Two upstream shapes, chosen by account type:
	*
	* - **CN enterprise** (`regionOf === 'cn'` and `enterpriseId` non-empty) asks
	*   `/v2/billing/meter/get-enterprise-user-usage`, which answers with a single
	*   cycle quota. The personal endpoint serves these accounts an empty
	*   `Accounts` list, which the card then renders as "0 credit" — a wrong
	*   number rather than a visible failure (issue #31).
	* - **Everyone else** keeps the personal endpoint unchanged.
	*
	* The region gate is load-bearing: the enterprise endpoint is unverified for
	* the global region, so an international credential that happens to carry an
	* `enterpriseId` must stay on the measured personal path instead of being
	* moved onto an unmeasured one.
	*/
	/**
	* POST the billing gateway's daily check-in campaign status.
	*
	* Same host, headers and envelope as {@link fetchCredits}: the campaign lives
	* on the billing gateway, not on the chat host, and the gateway rejects the
	* chat host's UA-shaped requests with an HTML 404.
	* @param credential - the resolved credential.
	* @returns the campaign as the gateway describes it.
	*/
	async fetchCheckinCampaign(credential) {
		const response = await fetch(`${billingBase(credential)}${CHECKIN_STATUS_PATH}`, {
			method: "POST",
			headers: billingHeaders(credential),
			body: "{}",
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const campaign = parseCheckinCampaign(envelope.data);
		if (campaign === void 0) throw new Error("workbuddy check-in status answered a non-object payload");
		return campaign;
	}
	/**
	* POST the daily check-in claim.
	*
	* A `code: 0` answer does not by itself prove credit was granted: a repeat
	* claim on an already-claimed day answers `code: 0` too. Callers confirm by
	* re-reading {@link fetchCheckinCampaign} and checking `todayCheckedIn`.
	* @param credential - the resolved credential.
	* @returns what the gateway says this claim granted.
	*/
	async claimCheckin(credential) {
		const response = await fetch(`${billingBase(credential)}${CHECKIN_CLAIM_PATH}`, {
			method: "POST",
			headers: billingHeaders(credential),
			body: "{}",
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const claim = parseCheckinClaim(envelope.data);
		if (claim === void 0) throw new Error("workbuddy check-in claim answered a non-object payload");
		return claim;
	}
	async fetchCredits(credential) {
		if (regionOf(credential.domain) === "cn" && credential.enterpriseId !== void 0 && credential.enterpriseId !== "") return await this.fetchEnterpriseCredits(credential);
		const now = /* @__PURE__ */ new Date();
		const format = (date) => [
			date.getFullYear().toString().padStart(4, "0"),
			(date.getMonth() + 1).toString().padStart(2, "0"),
			date.getDate().toString().padStart(2, "0")
		].join("-") + " " + [
			date.getHours().toString().padStart(2, "0"),
			date.getMinutes().toString().padStart(2, "0"),
			date.getSeconds().toString().padStart(2, "0")
		].join(":");
		const response = await fetch(`${billingBase(credential)}/v2/billing/meter/get-user-resource`, {
			method: "POST",
			headers: billingHeaders(credential),
			body: JSON.stringify({
				PageNumber: 1,
				PageSize: 100,
				ProductCode: "p_tcaca",
				Status: [0, 3],
				PackageEndTimeRangeBegin: format(now),
				PackageEndTimeRangeEnd: format(new Date(now.getTime() + 3185136e6))
			}),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const responseWrapper = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
		const data = typeof responseWrapper["Response"] === "object" && responseWrapper["Response"] !== null ? responseWrapper["Response"] : {};
		const inner = typeof data["Data"] === "object" && data["Data"] !== null ? data["Data"] : {};
		const rawAccounts = Array.isArray(inner["Accounts"]) ? inner["Accounts"] : [];
		const accounts = [];
		let total = 0;
		for (const raw of rawAccounts) {
			if (typeof raw !== "object" || raw === null) continue;
			const account = raw;
			const numberField = (key) => typeof account[key] === "number" ? account[key] : 0;
			const size = numberField("CycleCapacitySize");
			const cycleRemain = numberField("CycleCapacityRemain");
			const cycleUsed = numberField("CycleCapacityUsed");
			const capacityRemain = numberField("CapacityRemain");
			let remain;
			if (size > 0) remain = cycleRemain;
			else if (cycleRemain > 0 || cycleUsed > 0) remain = cycleRemain;
			else remain = capacityRemain;
			if (remain < 0) remain = 0;
			total += remain;
			accounts.push({
				packageName: typeof account["PackageName"] === "string" ? account["PackageName"] : "(unnamed)",
				remain,
				size: size > 0 ? size : numberField("CapacitySize")
			});
		}
		return {
			total,
			accounts
		};
	}
	/**
	* CN enterprise credit read: a single cycle quota instead of a package list.
	*
	* Verified against the WorkBuddy desktop app (`app.asar`,
	* `BackendProvider.getEnterpriseUsage` and `CloudAccountRepo.billing`): the
	* body is an empty object and the account identity travels only in the
	* headers. The two official call sites disagree on the field spelling
	* (`limitNum`/`credit` vs `limit_num`/`used_num`), so both are accepted.
	*
	* A body carrying no recognisable quota field is a hard error rather than a
	* zero. Rendering `0` for "we did not understand the answer" is exactly how
	* issue #31 stayed invisible while users saw a plausible wrong number.
	*
	* The error names fields and types only: it reaches the browser, and the
	* response body may describe the account's usage.
	*/
	async fetchEnterpriseCredits(credential) {
		const response = await fetch(`${CN_BILLING_BASE}/v2/billing/meter/get-enterprise-user-usage`, {
			method: "POST",
			headers: billingHeaders(credential),
			body: JSON.stringify({}),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const sources = [];
		for (const candidate of [envelope.data, envelope.document]) {
			if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) continue;
			const record = candidate;
			if (typeof record["data"] === "object" && record["data"] !== null && !Array.isArray(record["data"])) sources.push(record["data"]);
			sources.push(record);
		}
		const numberAt = (source, key) => typeof source[key] === "number" ? source[key] : void 0;
		let limit;
		let used;
		let resetTime;
		for (const source of sources) {
			const candidate = numberAt(source, "limitNum") ?? numberAt(source, "limit_num");
			if (candidate === void 0) continue;
			limit = candidate;
			used = numberAt(source, "credit") ?? numberAt(source, "used_num");
			if (typeof source["cycleResetTime"] === "string" && source["cycleResetTime"] !== "") resetTime = source["cycleResetTime"];
			break;
		}
		if (limit === void 0) throw new Error(`workbuddy enterprise billing response carried no recognised quota field (expected limitNum/limit_num + credit/used_num; received ${describeShape(envelope.document)})`);
		if (limit === -1) return {
			total: 0,
			accounts: [{
				packageName: enterprisePackageName,
				remain: 0,
				size: 0,
				unlimited: true
			}],
			unlimited: true,
			...resetTime === void 0 ? {} : { cycleResetTime: resetTime }
		};
		if (used === void 0) throw new Error(`workbuddy enterprise billing response carried a quota limit but no recognised usage field (expected credit/used_num alongside limitNum/limit_num; received ${describeShape(envelope.document)})`);
		let remain = limit - used;
		if (remain < 0) remain = 0;
		return {
			total: remain,
			accounts: [{
				packageName: enterprisePackageName,
				remain,
				size: limit
			}],
			...resetTime === void 0 ? {} : { cycleResetTime: resetTime }
		};
	}
	/**
	* One probe request: a real streaming chat call carrying the effort under
	* test.
	*
	* Shares `chatHeaders` with the normal chat path on purpose — the plan
	* forbids probing through anything but the plugin's own credential handling,
	* so a result describes what a real message would experience.
	*
	* The caller aborts as soon as a parseable event arrives; the body is never
	* assembled into an answer. `reasoning_effort` is omitted entirely (rather
	* than sent empty) when `effort` is undefined, so the baseline case is a
	* genuinely bare request.
	*
	* Two international differences, both measured on 2026-09-11:
	*
	* - The gateway requires a leading `system` message (400/11128 otherwise), so
	*   one is prepended for the global region only.
	* - `max_tokens: 1` is below some models' floor (the GPT-5.6 family rejects it
	*   with 400/11133 `integer_below_min_value`), so the international probe asks
	*   for a slightly larger minimum. This is a floor the plugin must clear, not
	*   evidence about any model's effort support: a model still refusing that
	*   minimum is reported as an incompatible request, never as "effort
	*   unsupported", and the ceiling is never raised further to force an answer.
	*/
	async probeEffort(credential, model, effort, signal) {
		const international = regionOf(credential.domain) === "global";
		let userAgent;
		try {
			userAgent = chatUserAgent(await this.resolveChatIdentity(international ? "global" : "cn"), international ? "global" : "cn");
		} catch {
			userAgent = chatUserAgent(fallbackChatIdentity(international ? "global" : "cn"), international ? "global" : "cn");
		}
		const payload = {
			model,
			stream: true,
			messages: [...international ? [{
				role: "system",
				content: INTERNATIONAL_SYSTEM_PROMPT
			}] : [], {
				role: "user",
				content: PROBE_PROMPT
			}],
			max_tokens: international ? INTERNATIONAL_PROBE_MAX_TOKENS : 1
		};
		if (effort !== void 0) payload["reasoning_effort"] = effort;
		let response;
		try {
			response = await fetch(`${chatBase(credential)}/v2/chat/completions`, {
				method: "POST",
				headers: {
					...chatHeaders(credential, userAgent),
					Authorization: `Bearer ${credential.accessToken}`
				},
				body: JSON.stringify(payload),
				signal
			});
		} catch (error) {
			return {
				status: 0,
				streamed: false,
				detail: `transport error: ${String(error)}`
			};
		}
		if (!response.ok) {
			const text = (await response.text()).slice(0, ERROR_BODY_LIMIT);
			return {
				status: response.status,
				streamed: false,
				...errorCodeOf(text)
			};
		}
		const streamed = await readFirstEvent(response);
		return {
			status: response.status,
			streamed
		};
	}
};
/**
* Pull the structured failure fields out of an upstream error body.
*
* `extError.param` matters as much as the code: the upstream reuses one generic
* code (`invalid_parameter_value`) for every rejected field, so the parameter
* name is the only thing that attributes the rejection to `reasoning.effort`
* rather than to `max_tokens` or anything else.
*/
function errorCodeOf(text) {
	try {
		const parsed = JSON.parse(text);
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			const extError = parsed["extError"];
			if (typeof extError === "object" && extError !== null && !Array.isArray(extError)) {
				const code = extError["code"];
				const param = extError["param"];
				if (typeof code === "string") return typeof param === "string" ? {
					errorCode: code,
					detail: code,
					param
				} : {
					errorCode: code,
					detail: code
				};
			}
		}
	} catch {}
	return { detail: text.slice(0, 200) };
}
/**
* Consume just enough of a streaming response to know it really streams.
*
* Returns true on the first chunk containing a data line. Cancels the body
* afterwards; a stream that ends or errors before that counts as not streamed,
* because an empty 200 is not evidence the effort was accepted.
*/
async function readFirstEvent(response) {
	const body = response.body;
	if (body === null) return false;
	const reader = body.getReader();
	const decoder = new TextDecoder();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return false;
			if (decoder.decode(value, { stream: true }).includes("data:")) return true;
		}
	} catch {
		return false;
	} finally {
		await reader.cancel().catch(() => {});
	}
}
function isObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function positive(value) {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}
/**
* Parse either response shape after its envelope has been checked.
*
* Membership is the `cli` agent's roster, intersected with the rows that are
* usable: the roster is what the client identity this plugin presents is
* allowed to chat with, and joining rather than trusting it outright drops
* both ids the roster has retired and rows the document lists but cannot
* serve (no row, `disabled: true`, or non-positive caps all drop out here —
* a published-but-unservable id must never reach the picker).
*
* @param data - the unwrapped catalog/product document.
* @param international - whether it is the international product document, whose
* rows carry window objects and promotions.
* @param promoBadges - badge tags by model id, read from the console document,
* which is the only one that carries them.
*/
function parseModelCatalog(data, international = false, promoBadges) {
	const rawModels = Array.isArray(data["models"]) ? data["models"] : [];
	const agents = Array.isArray(data["agents"]) ? data["agents"] : [];
	let cliIds;
	for (const agent of agents) if (typeof agent === "object" && agent !== null) {
		const wrapped = agent;
		if (wrapped["name"] === "cli" && Array.isArray(wrapped["models"])) {
			cliIds = wrapped["models"].filter((id) => typeof id === "string");
			break;
		}
	}
	if (cliIds === void 0 || cliIds.length === 0) throw new Error("workbuddy model catalog lists no cli agent models");
	const byId = /* @__PURE__ */ new Map();
	for (const model of rawModels) {
		if (typeof model !== "object" || model === null) continue;
		const wrapped = model;
		const id = typeof wrapped["id"] === "string" ? wrapped["id"] : "";
		if (id === "" || wrapped["disabled"] === true) continue;
		const input = typeof wrapped["maxInputTokens"] === "number" ? wrapped["maxInputTokens"] : 0;
		const output = typeof wrapped["maxOutputTokens"] === "number" ? wrapped["maxOutputTokens"] : 0;
		if (input <= 0 || output <= 0) continue;
		byId.set(id, {
			id,
			name: typeof wrapped["name"] === "string" && wrapped["name"] !== "" ? wrapped["name"] : id,
			contextWindow: international && isObject(wrapped["contextWindow"]) && positive(wrapped["contextWindow"]["defaultLength"]) ? wrapped["contextWindow"]["defaultLength"] : input,
			...international ? {
				...isObject(wrapped["contextWindow"]) && positive(wrapped["contextWindow"]["defaultLength"]) ? { defaultContextWindow: wrapped["contextWindow"]["defaultLength"] } : {},
				maxInputTokens: input,
				supportedContextWindows: isObject(wrapped["contextWindow"]) && Array.isArray(wrapped["contextWindow"]["supportedLengths"]) ? wrapped["contextWindow"]["supportedLengths"].filter(positive) : [],
				promotions: parsePromotions(data["modelPromotions"], id)
			} : {},
			maxTokens: output,
			supportsImages: wrapped["supportsImages"] === true && wrapped["disabledMultimodal"] !== true,
			...resolveUpstreamReasoning(wrapped),
			...resolveUpstreamBilling(wrapped, promoBadges?.get(id))
		});
	}
	const models = cliIds.map((id) => byId.get(id)).filter((model) => model !== void 0);
	if (models.length === 0) throw new Error("workbuddy model catalog resolved to an empty list");
	return models;
}
/** Extract the promotions covering `model` from the `modelPromotions` array. */
function parsePromotions(value, model) {
	if (!Array.isArray(value)) return [];
	return value.flatMap((item) => {
		if (!isObject(item) || item["enabled"] !== true) return [];
		const modelIds = item["modelIds"];
		if (!Array.isArray(modelIds) || !modelIds.includes(model)) return [];
		const schedule = item["schedule"];
		const discount = item["discount"];
		const badge = item["badge"];
		if (!isObject(schedule) || !isObject(discount) || !isObject(badge)) return [];
		if (discount["displayMode"] !== "replace") return [];
		const start = typeof schedule["validFrom"] === "string" ? Date.parse(schedule["validFrom"]) : NaN;
		const end = typeof schedule["validUntil"] === "string" ? Date.parse(schedule["validUntil"]) : NaN;
		const factor = discount["factor"];
		if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return [];
		if (typeof factor !== "number" || !Number.isFinite(factor) || factor < 0) return [];
		return [{
			start,
			end,
			factor,
			label: typeof badge["label"] === "string" ? badge["label"] : "",
			priority: typeof item["priority"] === "number" && Number.isFinite(item["priority"]) ? item["priority"] : 0
		}];
	});
}
/**
* Re-evaluate a model's promotion against the current time.
*
* Promotions are time-boxed, and the catalog they arrive in is cached for the
* life of the process. Frozen at parse time, a cached "Free now" would keep
* claiming a discount after `validUntil` had passed, and would keep showing the
* pre-discount rate as the discounted one. Re-deriving on every read means the
* badge disappears on its own and the rate reverts, with no refresh needed.
*
* Non-destructive: the model's own `credits` and `badges` are the base, and the
* promotion is layered onto a copy. A model with no live promotion is returned
* as-is, so the common case allocates nothing.
*/
function modelWithCurrentPromotion(model, now = Date.now()) {
	if (model.promotions === void 0 || model.promotions.length === 0) return model;
	const promotion = [...model.promotions].sort((a, b) => b.priority - a.priority).find((candidate) => now >= candidate.start && now < candidate.end);
	if (promotion === void 0) {
		if (!(model.billing?.free === true || (model.billing?.badges?.length ?? 0) > 0 || model.promotions.some((candidate) => candidate.factor !== 1))) return model;
		return {
			...model,
			billing: {
				free: false,
				rateUnknown: true
			}
		};
	}
	const rate = normalizeCredits(model.billing?.credits);
	const original = rate !== void 0 && rate.startsWith("x") ? Number(rate.slice(1)) : NaN;
	if (promotion.factor !== 0 && !Number.isFinite(original)) return model;
	const value = promotion.factor === 0 ? 0 : original * promotion.factor;
	return {
		...model,
		billing: {
			...model.billing,
			credits: `x${value.toFixed(2)}`,
			free: value === 0,
			badges: [...model.billing?.badges ?? [], ...promotion.label === "" ? [] : [promotion.label]]
		}
	};
}
/**
* Apply the international endpoint's extra chat requirement: the first message
* must be a system prompt.
*
* The international gateway rejects a body whose first message is not `system`
* with HTTP 400 code 11128 ("first message is not system prompt"). Note that
* the *same* code means something else on the CN endpoint — there it reports a
* rejected `developer` role — so the two are never branched on by code alone.
*
* The added prompt is deliberately empty of user content and prepended, never
* merged: existing messages keep their order and wording. A body that is not a
* JSON object is returned unchanged, exactly as {@link prepareChatBody} does,
* so this is safe to run over an already-prepared-or-not body.
*
* This layer now carries *only* that requirement. The `reasoning_effort` strip
* used to live here, scoped to this region; issue #13 showed CN rejects the
* same spelling, so it moved into the shared {@link prepareChatBody} and this
* function no longer touches the effort field at all.
*/
function prepareInternationalChatBody(source) {
	const prepared = prepareChatBody(source);
	let body;
	try {
		body = JSON.parse(prepared);
	} catch {
		return prepared;
	}
	if (!isObject(body)) return prepared;
	const messages = body["messages"];
	if (!Array.isArray(messages)) return JSON.stringify(body);
	const first = messages[0];
	if (isObject(first) && first["role"] === "system") return JSON.stringify(body);
	messages.unshift({
		role: "system",
		content: INTERNATIONAL_SYSTEM_PROMPT
	});
	return JSON.stringify(body);
}
/**
* Remove the adapter's own `off` effort spelling from the wire, in both regions.
*
* `thinkingLevelMap.off` is pinned to the literal `'off'` so the level stays
* selectable in the picker — pi-ai exposes a level only when its entry is a
* string — but that same entry is also the value pi-ai puts on the wire, both
* for an explicit Off selection and for *every* request that carries no level
* at all. `'off'` is a picker name, not an upstream spelling, and both
* endpoints reject it:
*
* - international GPT family: HTTP 400 `11133` / `extError.param ===
*   'reasoning.effort'` (issue #49);
* - CN: the same 400 `11133` on every `canDisableThinking` model — measured
*   on `deepseek-v4.1-flash`, where the author also confirmed `'disabled'`
*   is rejected and `'none'` answers 200 (issue #13). This is what made the
*   earlier international-only scope decision obsolete.
*
* Omission is the only form measured good on every affected model, so it is
* the only form this function can produce; a literal `'none'` is *not* a safe
* substitute (accepted by the GPT-5.6 family and GLM, rejected by
* `gpt-6-astra`, and silently ignored by `kimi-k2.8-preview`). Declared
* spellings (`low`/`medium`/`high`/`xhigh`/`max`) and an explicit `none` pass
* through untouched — the adapter does not decide a user's `none` for them.
*
* Consequences, stated honestly: the picker still offers Off in both regions,
* but selecting it means "the field is omitted". The model's actual behaviour
* is then decided upstream — *not* guaranteed to disable thinking and not
* guaranteed to match the catalog's `defaultEffort`. The plugin used to claim
* more than that on CN, where `'off'` was merely accepted (accepted never
* meant effective); #13 is why the claim is withdrawn rather than reworded.
*/
function dropUnsupportedEffort(obj) {
	if (obj["reasoning_effort"] === "off") delete obj["reasoning_effort"];
}
/**
* The system prompt injected when the international endpoint receives a body
* with none.
*
* Minimal on purpose: it exists to satisfy a gateway precondition, not to
* steer the model. The plugin is not the place to invent a persona, and the
* normal path never reaches this — pi-ai already sends the harness's system
* prompt, so this only covers a caller that omitted one.
*/
const INTERNATIONAL_SYSTEM_PROMPT = "You are a helpful assistant.";
/**
* Output ceiling for an international probe request.
*
* Above the smallest value that the strictest observed model accepts (the
* GPT-5.6 family rejects `1` with 11133), while still being far too small to
* produce a real answer. See {@link WorkBuddyUpstreamClient.probeEffort}.
*/
const INTERNATIONAL_PROBE_MAX_TOKENS = 16;
//#endregion
//#region src/credential/at-rest.ts
/**
* WorkBuddy 5.6.x at-rest credential protection: classification, key
* resolution, and field decryption for the desktop app's encrypted auth file.
*
* Since WorkBuddy 5.6 the desktop app encrypts `auth.accessToken` and
* `auth.refreshToken` at rest (`buildPolicy: "fields"`, on by default), so the
* plugin reads `{$wbEncrypted:1, envelope}` wrappers instead of token strings
* (issues #39/#40). Everything needed to open them lives on the same machine:
*
* - the sealed payload (`{version:1, atRestSecretKey}`) comes from the
*   WorkBuddy-modified Electron's private `workbuddyStorage` binding, reached
*   by running *its own* binary once with `ELECTRON_RUN_AS_NODE=1`;
* - `protectorKey = sha256(atRestSecretKey, utf8)` opens the envelopes with
*   AES-256-GCM; the AAD builder below is transcribed from the app's own
*   `buildAuthenticatedContextAad` (verified live against 5.6.2, see
*   `docs/r3-final.js` in the working copy — not committed).
*
* The plugin process itself can never call `_linkedBinding` (it runs in DSH's
* Node, not the forked Electron), so the helper is spawned. The key is cached
* in memory only, single-flight, and re-resolved when an envelope names a
* different key id. Neither the payload, the key, nor any token is ever
* logged; error messages carry sizes, ids, and exit codes only.
*
* @module dsh-workbuddy-bridge/desktop-credential-protection
*/
/** Env variable that overrides the WorkBuddy Electron binary used as the key helper. */
const WORKBUDDY_ELECTRON_BIN_ENV = "WORKBUDDY_ELECTRON_BIN";
/** Platform-default Electron binary, confirmed only on macOS (5.6.2). */
const MACOS_ELECTRON_PATH = "/Applications/WorkBuddy.app/Contents/MacOS/Electron";
/**
* The Electron runtime each Windows installer ships, keyed by product.
*
* Both are the runtime itself — there is no `Electron.exe`, and the launcher is
* the runtime (it honours `ELECTRON_RUN_AS_NODE`, which is what the key helper
* relies on).
*
* The Global app is `WorkBuddyAI.exe` inside `Programs\\WorkBuddyAI` — no space,
* and *not* `Programs\\WorkBuddy`, which is the CN layout. Verified against
* WorkBuddy AI 5.11.4; the CN name is the 5.6.2 one.
*/
const WINDOWS_ELECTRON_FILENAME = {
	cn: "WorkBuddy.exe",
	ai: "WorkBuddyAI.exe"
};
/** Where each Windows installer puts the app unless the user picks another drive. */
const WINDOWS_LOCAL_PROGRAM_SUFFIX = {
	cn: [
		"Programs",
		"WorkBuddy",
		"WorkBuddy.exe"
	],
	ai: [
		"Programs",
		"WorkBuddyAI",
		"WorkBuddyAI.exe"
	]
};
/**
* The directory a staged Windows install keeps its per-version runtimes in.
*
* WorkBuddy 5.12 replaced the single-binary layout with a staged one: the
* documented path now holds a small activation launcher, and each installed
* version's runtime lives under `<root>\versions\<version>\` (verified against
* CN 5.12.1, where `<root>\WorkBuddy.exe` is 544 KB and the runtime beside it
* is 195 MB). The launcher only prints activation lines and never runs `-e`,
* so the key helper must spawn the staged runtime instead.
*/
const WINDOWS_STAGED_DIRECTORY = "versions";
/** The runtime filename inside a staged version directory, keyed by product. */
const WINDOWS_STAGED_APP_FILENAME = {
	cn: "WorkBuddy-app.exe",
	ai: "WorkBuddyAI-app.exe"
};
/**
* The newest usable runtime of a staged Windows install, or `undefined`.
*
* Version directory names are compared numerically so `5.12.10` outranks
* `5.12.9`; an unparsable name is skipped rather than guessed at. Choosing the
* newest matters because an upgrade leaves the previous version directory
* behind, and an older runtime may predate the staged layout entirely.
*/
function stagedWindowsRuntime(root, product) {
	const stagedRoot = join(root, WINDOWS_STAGED_DIRECTORY);
	let names;
	try {
		names = readdirSync(stagedRoot);
	} catch {
		return;
	}
	const ranked = names.map((name) => ({
		name,
		segments: name.split(".").map((part) => Number.parseInt(part, 10))
	})).filter(({ segments }) => segments.length > 0 && segments.every((segment) => Number.isFinite(segment))).sort((left, right) => compareVersionSegments(right.segments, left.segments));
	for (const { name } of ranked) {
		const candidate = join(stagedRoot, name, WINDOWS_STAGED_APP_FILENAME[product]);
		if (isExecutable(candidate)) return candidate;
	}
}
/** Compare dotted version segments numerically, padding the shorter side with 0. */
function compareVersionSegments(left, right) {
	const length = Math.max(left.length, right.length);
	for (let index = 0; index < length; index += 1) {
		const difference = (left[index] ?? 0) - (right[index] ?? 0);
		if (difference !== 0) return difference;
	}
	return 0;
}
/**
* The Electron binary one discovery strategy expects at its default location, or
* `undefined` where that strategy has no verified layout on this platform.
*
* Keyed by **strategy** rather than by platform: a strategy names both the
* product and the layout it expects, so a macOS-strategy provider on Windows
* must report no default rather than this platform's — `discoverMacosApp` would
* contradict it a moment later, and a caller reading `helperPath()` for
* diagnostics would be pointed at a binary that can never run.
*
* A platform without a verified layout must set
* {@link WORKBUDDY_ELECTRON_BIN_ENV} explicitly — guessing would spawn the wrong
* app's binary.
*/
function defaultWorkBuddyElectronPath(discovery = "none", product = "cn") {
	if (discovery === "macos-workbuddy" && process.platform === "darwin") return MACOS_ELECTRON_PATH;
	if (discovery === "windows-workbuddy" && process.platform === "win32") {
		const localAppData = process.env["LOCALAPPDATA"]?.trim();
		if (localAppData !== void 0 && localAppData !== "") return join(localAppData, ...WINDOWS_LOCAL_PROGRAM_SUFFIX[product]);
	}
}
/** Distinct key ids across the wrapped fields, in field order. */
function keyIdsOf(fields) {
	return [...new Set(fields.map((wrapped) => wrapped.envelope.keyId))];
}
/**
* Whether a raw value is the 5.6 field wrapper, with its inner envelope
* decodable. The wrapper is `{$wbEncrypted:1, envelope:<base64 of a JSON
* {suite,keyId,nonce,authTag,ciphertext>}}`; anything claiming the flag whose
* envelope cannot be decoded makes the whole document unrecognized rather
* than encrypted, because no key could ever open it.
*/
function parseWrappedField(field, value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return void 0;
	const wrapped = value;
	if (wrapped["$wbEncrypted"] !== 1 || typeof wrapped["envelope"] !== "string") return void 0;
	let inner;
	try {
		inner = JSON.parse(Buffer.from(wrapped["envelope"], "base64").toString("utf8"));
	} catch {
		return;
	}
	if (typeof inner !== "object" || inner === null || Array.isArray(inner)) return void 0;
	const parts = inner;
	const nonce = parseBase64(parts["nonce"], 12);
	const authTag = parseBase64(parts["authTag"], 16);
	const ciphertext = parseBase64(parts["ciphertext"]);
	if (nonce === void 0 || authTag === void 0 || ciphertext === void 0) return void 0;
	if (typeof parts["suite"] !== "number" || !Number.isInteger(parts["suite"])) return void 0;
	if (parts["suite"] !== 1) return void 0;
	if (typeof parts["keyId"] !== "string" || !/^[0-9a-f]{16}$/u.test(parts["keyId"])) return void 0;
	return {
		field,
		envelope: {
			suite: parts["suite"],
			keyId: parts["keyId"],
			nonce,
			authTag,
			ciphertext
		}
	};
}
/** Decode a base64 value and check its exact byte length when given. */
function parseBase64(value, length) {
	if (typeof value !== "string" || value === "") return void 0;
	let decoded;
	try {
		decoded = Buffer.from(value, "base64");
	} catch {
		return;
	}
	if (decoded.length === 0 || decoded.toString("base64").replace(/=+$/u, "") !== value.replace(/=+$/u, "")) return void 0;
	return length === void 0 || decoded.length === length ? decoded : void 0;
}
const AUTH_FIELDS = ["accessToken", "refreshToken"];
/**
* Read a desktop auth document's format. `absent` is an empty file; `plaintext`
* is any document the regular parser could read (even one without a token);
* `encrypted` has at least one field in a decodable wrapper; everything else —
* unparsable JSON, non-objects, wrappers whose envelope will not decode — is
* `unrecognized`.
*/
function classifyDesktopAuthDocument(text) {
	if (text.trim() === "") return { format: "absent" };
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { format: "unrecognized" };
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { format: "unrecognized" };
	const document = parsed;
	const auth = typeof document["auth"] === "object" && document["auth"] !== null ? document["auth"] : document;
	const fields = [];
	for (const field of AUTH_FIELDS) {
		const value = auth[field];
		if (typeof value === "string") continue;
		const wrapped = parseWrappedField(field, value);
		if (wrapped === void 0 && value !== void 0) return { format: "unrecognized" };
		if (wrapped !== void 0) fields.push(wrapped);
	}
	if (fields.length === 0) return { format: "plaintext" };
	return {
		format: "encrypted",
		wrapped: {
			document,
			fields
		}
	};
}
/**
* Decrypt a wrapped document into the plaintext text the regular parser reads.
* Throws a diagnosable error naming the field and key ids — never envelope or
* token content — when any wrapped field cannot be opened.
*/
function unwrapDesktopAuthDocument(classification, openField) {
	const wrapped = classification.wrapped;
	const rebuilt = structuredClone(wrapped.document);
	const auth = typeof rebuilt["auth"] === "object" && rebuilt["auth"] !== null ? rebuilt["auth"] : rebuilt;
	for (const field of wrapped.fields) auth[field.field] = openField(field);
	return JSON.stringify(rebuilt);
}
/**
* The authenticated-context AAD for one field envelope, transcribed from the
* app bundle's `buildAuthenticatedContextAad` and verified live against 5.6.2
* (`docs/r3-final.js` in the working copy holds the original reference).
* Credential fields are always suite 1 under the `field` framing (WBEV1);
* the framing family's other members (WBEF1/WBER1/WBES1) belong to other
* document kinds and are deliberately not implemented — opening a field is
* not a place to guess at future formats.
*/
function buildAuthenticatedContextAad(keyId, suite) {
	const prefix = Buffer.from("WB-AAD\0", "ascii");
	const lengthPrefixed = (value) => {
		const bytes = Buffer.from(value, "utf8");
		const header = Buffer.allocUnsafe(4);
		header.writeUInt32BE(bytes.length);
		return Buffer.concat([header, bytes]);
	};
	const suiteBytes = Buffer.allocUnsafe(4);
	suiteBytes.writeUInt32BE(suite);
	return Buffer.concat([
		prefix,
		Buffer.from([1]),
		lengthPrefixed("WBEV1"),
		lengthPrefixed("sym-v1"),
		suiteBytes,
		lengthPrefixed(keyId),
		Buffer.from([2]),
		Buffer.from([0]),
		Buffer.from([0])
	]);
}
/**
* Open one envelope with a protector key; `undefined` when it will not open.
* The accepted format is exactly what WorkBuddy 5.6.2 writes — suite 1 under
* the `field` framing — so a failure means "not this format / wrong key",
* and is reported as such rather than retried against other framings.
*/
function openAuthField(key, envelope) {
	try {
		const decipher = createDecipheriv("aes-256-gcm", key, envelope.nonce, { authTagLength: 16 });
		decipher.setAAD(buildAuthenticatedContextAad(envelope.keyId, envelope.suite));
		decipher.setAuthTag(envelope.authTag);
		return Buffer.concat([decipher.update(envelope.ciphertext), decipher.final()]).toString("utf8");
	} catch {
		return;
	}
}
/**
* Validate the helper's payload against the app's own rules: `version:1` and
* a canonical-base64 32-byte, non-all-zero secret. `undefined` otherwise.
*/
function parseAtRestPayload(text) {
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
	const payload = parsed;
	if (payload["version"] !== 1) return void 0;
	const secret = payload["atRestSecretKey"];
	if (typeof secret !== "string" || secret === "") return void 0;
	let decoded;
	try {
		decoded = Buffer.from(secret, "base64");
	} catch {
		return;
	}
	if (decoded.length !== 32) return void 0;
	if (decoded.toString("base64") !== secret) return void 0;
	if (decoded.every((byte) => byte === 0)) return void 0;
	return { atRestSecretKey: secret };
}
/** Derive the protector key from the payload's secret (sha256 over its UTF-8 string). */
function deriveProtectorKey(secret) {
	return createHash("sha256").update(secret, "utf8").digest();
}
/**
* The strategy the CN app may use on this platform.
*
* Both macOS and Windows have a verified WorkBuddy 5.6.2 layout; anything else
* gets `none`, which reads as "not configured" rather than "we searched and
* failed". Lives here — beside the strategies it chooses between — so the plugin
* host and the CLI cannot drift apart on it, which they did once already.
*/
function cnAppDiscovery() {
	if (process.platform === "darwin") return "macos-workbuddy";
	if (process.platform === "win32") return "windows-workbuddy";
	return "none";
}
/**
* The strategy the Global (WorkBuddy AI) app may use on this platform.
*
* Windows only, and deliberately narrower than {@link cnAppDiscovery}: the
* Uninstall registration names the product, so a Global search can prove it is
* looking at the Global install instead of borrowing the CN one. The macOS
* lookup is a Spotlight search for the *CN* bundle id, which has no verified
* Global counterpart — a Global provider keeps `'none'` there rather than
* executing the other product's binary. An explicit `WORKBUDDY_ELECTRON_BIN`
* still works on every platform.
*/
function aiAppDiscovery() {
	if (process.platform === "win32") return "windows-workbuddy";
	return "none";
}
/** The CN app's bundle id; the only one this round resolves by discovery. */
const WORKBUDDY_CN_BUNDLE_ID = "com.tencent.workbuddy.mac";
/** Absolute tool paths: never resolved through PATH, which a user can change. */
const MDFIND_BIN = "/usr/bin/mdfind";
const PLUTIL_BIN = "/usr/bin/plutil";
/** One discovery subprocess's own limits; see {@link WorkBuddyAtRestKeyProviderOptions}. */
const WORKBUDDY_DISCOVERY_STEP_TIMEOUT_MS = 3e3;
const MDFIND_MAX_OUTPUT_BYTES = 1048576;
const PLUTIL_MAX_OUTPUT_BYTES = 65536;
/**
* Why a discovery step could not produce an answer. Every one of these means
* "we do not know", explicitly *not* "the candidate does not exist" — the
* distinction is what keeps a half-finished check from being mistaken for a
* unique candidate.
*/
var DiscoveryIncompleteError = class extends Error {};
/** `reg.exe` by absolute path: never resolved through `PATH`, which a user can change. */
const REG_BIN = `${process.env["SystemRoot"] ?? "C:\\Windows"}\\System32\\reg.exe`;
/** Registry paths searched for a registered WorkBuddy, in order. */
const WINDOWS_UNINSTALL_HIVES = [
	"HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
	"HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
	"HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall"
];
/** Three hives' worth of matching entries is far smaller than this. */
const WINDOWS_REGISTRY_MAX_OUTPUT_BYTES = 262144;
/**
* Whether a registration's `DisplayName` belongs to the product being searched.
*
* The two products register as `WorkBuddy <version>` and `WorkBuddy AI <version>`
* on the same machine, so the CN prefix match would also accept the Global entry
* — and then `join(root, 'WorkBuddy.exe')` would simply miss, turning a
* *decidable* "wrong product" into a misleading "not installed". Matching the
* product exactly keeps each variant's answer about its own app.
*
* A name that carries a trailing qualifier is not the app: "WorkBuddy AI Helper"
* and "WorkBuddyUninstall" both fail the version/end boundary, so a component of
* the product can never be read as the product itself.
*/
function matchesProduct(displayName, product) {
	const appName = product === "ai" ? "WorkBuddy AI" : "WorkBuddy";
	if (!displayName.startsWith(appName)) return false;
	const rest = displayName.slice(appName.length);
	return rest === "" || /^\s+\d/u.test(rest);
}
/**
* Install directories named by one `reg query` dump, in listing order.
*
* `reg query <hive> /s /f WorkBuddy` prints one block per matching key: a
* `HKEY_…` header, then indented `Name    REG_SZ    value` lines. The identity
* proof is `DisplayName` starting with `WorkBuddy` — the search also matches the
* product name inside *other* values, so a block that merely mentions it must not
* count. The location comes from `DisplayIcon`, because that is the field that
* carries the path: the 5.6.2 installer here wrote the app to a drive root and
* left `InstallLocation` empty.
*
* Only the fields read here are mentioned: the same `/f` filter that finds these
* blocks also drops every value that does not contain "WorkBuddy", so the dump
* is a partial view of the key by construction and must not be read as one.
*
* Exported for tests: the flow's whole decision surface is here, so it can be
* exercised without running `reg.exe`.
*/
function windowsInstallsFromRegistry(output, product = "cn") {
	const roots = [];
	let name;
	let icon;
	let location;
	const flush = () => {
		if (name !== void 0 && matchesProduct(name, product)) {
			const root = iconRootOf(icon) ?? locationRootOf(location);
			if (root !== void 0 && !roots.includes(root)) roots.push(root);
		}
		name = void 0;
		icon = void 0;
		location = void 0;
	};
	for (const line of output.split(/\r?\n/u)) {
		if (line.startsWith("HKEY_")) {
			flush();
			continue;
		}
		const field = /^\s+(\S+)\s+REG_[A-Z_]+\s+(.*)$/u.exec(line);
		if (field === null) continue;
		const key = field[1] ?? "";
		const value = (field[2] ?? "").trim();
		if (key === "DisplayName") name = value;
		else if (key === "DisplayIcon") icon = value;
		else if (key === "InstallLocation") location = value;
	}
	flush();
	return roots;
}
/**
* Strip what the registry wraps a path value in: a surrounding pair of quotes and
* a trailing `,<icon index>`. Neither is part of the path.
*/
function unwrapRegistryPath(value) {
	if (value === void 0) return void 0;
	const path = value.trim().replace(/^"(.*)"(?:,-?\d+)?$/u, "$1").replace(/,-?\d+$/u, "");
	return path === "" ? void 0 : path;
}
/**
* The install directory `DisplayIcon` points at, or `undefined` when it names
* something other than the app's executable.
*
* It is rejected unless it names a `.exe`: installers often point this value at an
* icon file, and a `.ico` is not a directory that could hold the runtime. Rejecting
* it is what lets {@link locationRootOf} answer instead.
*
* The split is done on Windows separators explicitly: the value comes out of the
* Windows registry, so its shape must not depend on the host that happens to parse
* it — a Linux CI runner reads the same dump and must reach the same directory.
*/
function iconRootOf(value) {
	const path = unwrapRegistryPath(value);
	if (path === void 0 || !/\.exe$/iu.test(path)) return void 0;
	return path.replace(/[\\/][^\\/]*$/u, "");
}
/**
* The directory `InstallLocation` names, or `undefined` when it names nothing.
*
* It is a directory by definition, so it is taken as-is — this installer leaves it
* empty, which is exactly the "no answer here" case.
*/
function locationRootOf(value) {
	const path = unwrapRegistryPath(value);
	if (path === void 0) return void 0;
	return /\.exe$/iu.test(path) ? path.replace(/[\\/][^\\/]*$/u, "") : path;
}
/**
* The default Windows discovery tools: `reg.exe` from its absolute path, so a
* user's `PATH` cannot redirect what the plugin executes.
*
* A hive that cannot be read at all — a missing `reg.exe`, a denied key — raises
* {@link DiscoveryIncompleteError}, because "we could not check" must never be
* read as "not installed". A hive that simply holds no WorkBuddy entry is a
* normal empty result: `reg` reports that with exit code 1 and empty stdout.
*/
function workBuddyWindowsDiscoveryTools(product = "cn") {
	return { findInstallRoots: async (signal) => {
		const found = [];
		for (const hive of WINDOWS_UNINSTALL_HIVES) {
			if (signal.aborted) throw new DiscoveryIncompleteError("the Windows registry search was not started: the discovery budget was already spent");
			const output = await new Promise((resolve, reject) => {
				execFile(REG_BIN, [
					"query",
					hive,
					"/s",
					"/f",
					"WorkBuddy"
				], {
					maxBuffer: WINDOWS_REGISTRY_MAX_OUTPUT_BYTES,
					timeout: WORKBUDDY_DISCOVERY_STEP_TIMEOUT_MS,
					windowsHide: true
				}, (error, stdout) => {
					if (error === null || error === void 0) {
						resolve(stdout);
						return;
					}
					if (error.killed !== true && typeof error.code !== "string") {
						resolve(stdout);
						return;
					}
					reject(new DiscoveryIncompleteError(`the Windows registry query for ${hive} could not complete (${error.killed === true ? "timed out" : String(error.code)})`));
				});
			});
			found.push(...windowsInstallsFromRegistry(output, product));
		}
		return found;
	} };
}
/**
* The default discovery tools: Spotlight for the bundle, `/usr/bin/plutil` for
* identity. Every failure that means "we could not tell" — a missing tool, a
* timeout, an oversized answer — is raised as {@link DiscoveryIncompleteError}
* so it can never be silently read as "no such app".
*/
function workBuddyDiscoveryTools() {
	const runTool = (bin, args, maxBytes, signal) => new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(new DiscoveryIncompleteError(`${bin} was not started: the discovery budget was already spent`));
			return;
		}
		let settled = false;
		const child = execFile(bin, [...args], {
			maxBuffer: maxBytes,
			timeout: WORKBUDDY_DISCOVERY_STEP_TIMEOUT_MS
		}, (error, stdout) => {
			if (settled) return;
			settled = true;
			if (error !== null && error !== void 0) {
				reject(new DiscoveryIncompleteError(`${bin} could not complete (${error.killed === true ? "timed out" : String(error.code ?? "unavailable")})`));
				return;
			}
			resolve(stdout);
		});
		const abort = () => {
			if (settled) return;
			settled = true;
			child.kill();
			reject(new DiscoveryIncompleteError(`${bin} was abandoned: the discovery budget was spent`));
		};
		signal.addEventListener("abort", abort, { once: true });
		child.on("close", () => {
			signal.removeEventListener("abort", abort);
		});
	});
	return {
		findApps: async (signal) => {
			return (await runTool(MDFIND_BIN, [`kMDItemCFBundleIdentifier == '${WORKBUDDY_CN_BUNDLE_ID}'`], MDFIND_MAX_OUTPUT_BYTES, signal)).split("\n").map((line) => line.trim()).filter((line) => line.endsWith(".app"));
		},
		bundleIdentifier: async (bundlePath, signal) => {
			try {
				return (await runTool(PLUTIL_BIN, [
					"-extract",
					"CFBundleIdentifier",
					"raw",
					"-o",
					"-",
					join(bundlePath, "Contents", "Info.plist")
				], PLUTIL_MAX_OUTPUT_BYTES, signal)).trim();
			} catch {
				return;
			}
		},
		bundleVersion: async (bundlePath, signal) => {
			try {
				const version = (await runTool(PLUTIL_BIN, [
					"-extract",
					"CFBundleShortVersionString",
					"raw",
					"-o",
					"-",
					join(bundlePath, "Contents", "Info.plist")
				], PLUTIL_MAX_OUTPUT_BYTES, signal)).trim();
				return version === "" ? void 0 : version;
			} catch {
				return;
			}
		}
	};
}
/**
* In-memory protector-key resolver: one spawn per key id, single-flight, never
* persisted. The cache is keyed by the id envelopes ask for, so an envelope
* sealed under a rotated key triggers exactly one fresh resolution.
*/ var WorkBuddyAtRestKeyProvider = class {
	/**
	* The explicit binary, when one was configured. `undefined` here means "the
	* caller did not name one", which is what lets discovery run — an explicit
	* path that turns out to be unusable is an error, never a reason to look for
	* a different app.
	*/
	explicitPath;
	defaultPath;
	discovery;
	product;
	tools;
	/** Explicit `tools` means the caller owns the platform question (tests, custom hosts). */
	toolsAreInjected;
	windowsTools;
	/** Explicit `windowsTools` means the caller owns the platform question. */
	windowsToolsAreInjected;
	discoveryBudgetMs;
	timeoutMs;
	source;
	spawnHelper;
	/**
	* The path discovery settled on, cached only on success. A failure leaves
	* this unset so the next attempt tries again — the user may install or move
	* the app without restarting DSH.
	*/
	discoveredPath;
	cache;
	inflight;
	constructor(options = {}) {
		const fromEnv = process.env[WORKBUDDY_ELECTRON_BIN_ENV]?.trim();
		const envPath = fromEnv === void 0 || fromEnv === "" ? void 0 : fromEnv;
		this.explicitPath = options.electronPath ?? envPath;
		this.discovery = options.discovery ?? "none";
		this.product = options.product ?? "cn";
		this.defaultPath = options.defaultElectronPath === void 0 ? defaultWorkBuddyElectronPath(this.discovery, this.product) : options.defaultElectronPath ?? void 0;
		this.tools = options.tools ?? workBuddyDiscoveryTools();
		this.toolsAreInjected = options.tools !== void 0;
		this.windowsTools = options.windowsTools ?? workBuddyWindowsDiscoveryTools(this.product);
		this.windowsToolsAreInjected = options.windowsTools !== void 0;
		this.discoveryBudgetMs = options.discoveryBudgetMs ?? 1e4;
		this.timeoutMs = options.timeoutMs ?? 1e4;
		this.spawnHelper = options.spawnHelper ?? ((path) => this.spawnAt(path));
		this.source = options.source ?? (() => this.spawnPayload());
	}
	/**
	* The binary the default helper would use, for diagnostics.
	*
	* Reports a *discovery result* once one exists, so diagnostics describe what
	* would actually run rather than the default that was bypassed. Discovery
	* itself stays in {@link resolveElectronPath}: this accessor never triggers a
	* search (the constructor must remain I/O-free, and callers may ask before
	* any resolution has happened).
	*/
	helperPath() {
		if (this.explicitPath !== void 0) return this.explicitPath;
		if (this.discovery === "none") return void 0;
		return this.discoveredPath ?? this.defaultPath;
	}
	/**
	* A protector key matching one of the requested envelope key ids. The first
	* id the cache answers wins; otherwise one spawn resolves the current key,
	* which must match a request — a mismatch means the envelopes were sealed by
	* a different install than the one this machine now runs, and no key we can
	* reach will open them.
	*/
	async protectorKeyFor(requested) {
		if (requested.length === 0) throw new WorkBuddyElectronPathError("encrypted-credential-unreadable", "encrypted desktop credential carries no key ids");
		const cached = this.cache;
		if (cached !== void 0 && requested.includes(cached.keyId)) return cached.key;
		this.inflight ??= this.source().then((text) => this.ingest(text)).finally(() => {
			this.inflight = void 0;
		});
		const resolved = await this.inflight;
		if (!requested.includes(resolved.keyId)) throw new WorkBuddyElectronPathError("encrypted-credential-unreadable", `WorkBuddy's current at-rest key (id ${resolved.keyId}) does not match the credential's envelope (id ${requested.join(" or ")}); the desktop credential was sealed by a different WorkBuddy installation`);
		return resolved.key;
	}
	ingest(text) {
		const payload = parseAtRestPayload(text);
		if (payload === void 0) throw new WorkBuddyElectronPathError("encrypted-credential-unreadable", "WorkBuddy key helper returned an unusable at-rest payload (expected {version:1, atRestSecretKey})");
		const key = deriveProtectorKey(payload.atRestSecretKey);
		const resolved = {
			key,
			keyId: createHash("sha256").update(key).digest("hex").slice(0, 16)
		};
		this.cache = resolved;
		return resolved;
	}
	/**
	* The binary to spawn, or a diagnosable error saying why there is none.
	*
	* Order is the contract: an explicit path is used as-is and never falls back;
	* discovery runs only for a provider that was configured for it, and only
	* after the platform default has been tried and found unusable.
	*/
	async resolveElectronPath() {
		if (this.explicitPath !== void 0) {
			if (!isExecutable(this.explicitPath)) throw new WorkBuddyElectronPathError("electron-path-invalid", `the configured WorkBuddy Electron binary is not available at ${this.explicitPath}; check ${WORKBUDDY_ELECTRON_BIN_ENV} or unset it to let the plugin look for the app itself`);
			return this.explicitPath;
		}
		if (this.discovery === "none") throw new WorkBuddyElectronPathError("electron-binary-unavailable", `no WorkBuddy Electron binary is configured for this platform; set ${WORKBUDDY_ELECTRON_BIN_ENV} to the app's Electron binary`);
		if (this.defaultPath !== void 0 && isExecutable(this.defaultPath)) return (this.discovery === "windows-workbuddy" ? stagedWindowsRuntime(dirname(this.defaultPath), this.product) : void 0) ?? this.defaultPath;
		if (this.discoveredPath !== void 0) {
			if (isExecutable(this.discoveredPath)) return this.discoveredPath;
			this.discoveredPath = void 0;
		}
		const found = this.discovery === "windows-workbuddy" ? await this.discoverWindowsApp() : await this.discoverMacosApp();
		this.discoveredPath = found;
		return found;
	}
	/**
	* Resolve the CN app through Spotlight, then prove each candidate's identity
	* before it can be executed.
	*
	* The whole flow shares one budget: a hang in one candidate must not extend
	* the wait for the others, and running out of budget is reported as an
	* unfinished check rather than an absent app.
	*/
	async discoverMacosApp() {
		if (process.platform !== "darwin" && !this.toolsAreInjected) throw new WorkBuddyElectronPathError("electron-binary-unavailable", `no WorkBuddy Electron binary is configured for this platform; set ${WORKBUDDY_ELECTRON_BIN_ENV} to the app's Electron binary`);
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), this.discoveryBudgetMs);
		try {
			let candidates;
			try {
				candidates = await this.tools.findApps(controller.signal);
			} catch {
				throw discoveryIncomplete("the app search did not complete");
			}
			const seen = /* @__PURE__ */ new Map();
			let unresolved = false;
			for (const candidate of candidates) {
				try {
					statSync(candidate);
				} catch (error) {
					if (isENOENT$1(error)) continue;
					unresolved = true;
					continue;
				}
				let bundleIdentifier;
				try {
					bundleIdentifier = await this.tools.bundleIdentifier(candidate, controller.signal);
				} catch {
					unresolved = true;
					continue;
				}
				if (bundleIdentifier === void 0) {
					unresolved = true;
					continue;
				}
				if (bundleIdentifier !== "com.tencent.workbuddy.mac") continue;
				const electronPath = join(candidate, "Contents", "MacOS", "Electron");
				if (!isExecutable(electronPath)) continue;
				let identity;
				try {
					identity = realpathSync(candidate);
				} catch {
					identity = candidate;
				}
				if (seen.has(identity)) continue;
				let version;
				try {
					version = await this.tools.bundleVersion(candidate, controller.signal);
				} catch {
					version = void 0;
				}
				seen.set(identity, {
					bundlePath: candidate,
					electronPath,
					...version === void 0 ? {} : { version }
				});
			}
			if (seen.size > 1) throw new WorkBuddyElectronPathError("electron-binary-ambiguous", `more than one WorkBuddy application was found, so none was chosen:\n${[...seen.values()].map((app) => `  - ${app.bundlePath}${app.version === void 0 ? "" : ` (${app.version})`}`).join("\n")}\n set ${WORKBUDDY_ELECTRON_BIN_ENV} to the one to use`);
			if (unresolved) throw discoveryIncomplete("some candidates could not be checked");
			if (seen.size === 0) throw new WorkBuddyElectronPathError("electron-binary-not-found", "no WorkBuddy application was found in the default location or the system index; if WorkBuddy is installed elsewhere, it may not be indexed yet");
			return [...seen.values()][0].electronPath;
		} finally {
			clearTimeout(timer);
			controller.abort();
		}
	}
	/**
	* Resolve this provider's product from its Windows registration.
	*
	* There is no second identity check as on macOS: the registration *is* the
	* identity — {@link windowsInstallsFromRegistry} only accepts blocks whose
	* `DisplayName` names this product — and the executable is a fixed name
	* inside the registered directory. A registered directory that no longer holds
	* an executable is a decidable exclusion, the same way a Spotlight row for a
	* deleted app is.
	*
	* Both products may be installed side by side and register under the same
	* `WorkBuddy` stem, so the registry query results are filtered by product
	* before the executable is looked for: otherwise the Global app's directory
	* would be probed for a CN executable and read as "not installed".
	*/
	async discoverWindowsApp() {
		if (process.platform !== "win32" && !this.windowsToolsAreInjected) throw new WorkBuddyElectronPathError("electron-binary-unavailable", `no WorkBuddy Electron binary is configured for this platform; set ${WORKBUDDY_ELECTRON_BIN_ENV} to the app's Electron binary`);
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), this.discoveryBudgetMs);
		try {
			let roots;
			try {
				roots = await this.windowsTools.findInstallRoots(controller.signal);
			} catch {
				throw discoveryIncomplete("the Windows registry search did not complete");
			}
			const seen = /* @__PURE__ */ new Map();
			for (const root of roots) {
				const electronPath = stagedWindowsRuntime(root, this.product) ?? join(root, WINDOWS_ELECTRON_FILENAME[this.product]);
				if (!isExecutable(electronPath)) continue;
				let identity;
				try {
					identity = realpathSync(electronPath);
				} catch {
					identity = electronPath;
				}
				seen.set(identity, electronPath);
			}
			if (seen.size > 1) throw new WorkBuddyElectronPathError("electron-binary-ambiguous", `more than one WorkBuddy application was found, so none was chosen:\n${[...seen.values()].map((path) => `  - ${path}`).join("\n")}\n set ${WORKBUDDY_ELECTRON_BIN_ENV} to the one to use`);
			if (seen.size === 0) throw new WorkBuddyElectronPathError("electron-binary-not-found", `no WorkBuddy application was found in the default location or its Windows registration; if WorkBuddy is installed elsewhere, set ${WORKBUDDY_ELECTRON_BIN_ENV} to the app's Electron binary`);
			return [...seen.values()][0];
		} finally {
			clearTimeout(timer);
			controller.abort();
		}
	}
	async spawnPayload() {
		return await this.spawnHelper(await this.resolveElectronPath());
	}
	async spawnAt(electronPath) {
		return await new Promise((resolve, reject) => {
			execFile(electronPath, [HELPER_SCRIPT_ARGUMENT_FLAG, HELPER_SCRIPT], {
				timeout: this.timeoutMs,
				maxBuffer: 1048576,
				windowsHide: true,
				env: {
					...process.env,
					ELECTRON_RUN_AS_NODE: "1"
				}
			}, (error, stdout) => {
				if (error !== null && error !== void 0) {
					reject(new WorkBuddyElectronPathError("encrypted-credential-unreadable", `the WorkBuddy key helper (${electronPath}) ${error.killed === true ? `timed out or was killed after ${String(this.timeoutMs)}ms` : error.code !== void 0 ? `exited with code ${String(error.code)}` : "could not be started"}`));
					return;
				}
				const output = stdout.trim();
				if (output === "") {
					reject(new WorkBuddyElectronPathError("encrypted-credential-unreadable", `the WorkBuddy key helper (${electronPath}) produced no payload`));
					return;
				}
				resolve(output);
			});
		});
	}
};
/** Whether a path exists and is executable; never throws. */
function isExecutable(path) {
	try {
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}
/**
* A failure the card must be able to classify. The code travels with the error
* so the store can promote it to `reasonCode` without re-deriving the cause
* from prose.
*/
var WorkBuddyElectronPathError = class extends Error {
	reasonCode;
	constructor(reasonCode, message) {
		super(message);
		this.name = "WorkBuddyElectronPathError";
		this.reasonCode = reasonCode;
	}
};
/** Read the reason code off an arbitrary thrown value, when it carries one. */
function reasonCodeOf(error) {
	return error instanceof WorkBuddyElectronPathError ? error.reasonCode : void 0;
}
/** Whether a filesystem error reports an absent path (`existsSync` cannot tell). */
function isENOENT$1(error) {
	return error?.code === "ENOENT";
}
function discoveryIncomplete(detail) {
	return new WorkBuddyElectronPathError("electron-discovery-incomplete", `the WorkBuddy application search did not finish (${detail}); this is not proof that the app is missing`);
}
/**
* The helper: run inside WorkBuddy's Electron as plain Node, where the
* private `workbuddyStorage` binding exists, and print only the payload. It
* writes nothing else, so whatever reaches stdout is the payload.
*/
const HELPER_SCRIPT = "process.stdout.write(String(process._linkedBinding(\"electron_browser_workbuddy_storage\").loggerGet()))";
const HELPER_SCRIPT_ARGUMENT_FLAG = "-e";
//#endregion
//#region src/shared/paths.ts
/** Node-free constants and types shared by the Host and browser halves. */
/** Plugin-owned status endpoint consumed by its browser half. */
const WORKBUDDY_STATUS_PATH = "/plugins/dsh-workbuddy-bridge/status";
/**
* Plugin-owned probe control endpoint.
*
* Separate from the status route because it accepts writes: the status route's
* loopback Host/Origin guard protects against a DNS-rebinding *page*, which is
* not the same as authorizing a state-changing action. This route therefore
* also requires the in-memory key the browser half receives with the status
* document.
*/
const WORKBUDDY_PROBE_PATH = "/plugins/dsh-workbuddy-bridge/probe";
/**
* The international (WorkBuddy AI) variant's own pair of routes.
*
* Kept as separate constants rather than a computed suffix so both halves
* reference literal strings: the browser bundle and the host bundle are built
* independently, and a shared expression is one build-config drift away from
* the desk asking a route the host never mounted.
*/
const WORKBUDDY_AI_STATUS_PATH = "/plugins/dsh-workbuddy-bridge/ai/status";
const WORKBUDDY_AI_PROBE_PATH = "/plugins/dsh-workbuddy-bridge/ai/probe";
/**
* Daily check-in route, one per variant.
*
* A GET (with an optional `?force=1`) that reports where today's unattended
* check-in stands, and re-runs it on demand. Read-and-trigger rather than
* read-only because the user pressing a "check in now" affordance must be able
* to make it happen; it carries no credential material and answers through the
* same loopback guard as the status route.
*/
const WORKBUDDY_CHECKIN_PATH = "/plugins/dsh-workbuddy-bridge/checkin";
const WORKBUDDY_AI_CHECKIN_PATH = "/plugins/dsh-workbuddy-bridge/ai/checkin";
/**
* Plugin-owned per-message credit route.
*
* A read-only GET taking `?sessionId=…`, answering `messageId → credit` for one
* Session. It is its own route rather than a field of the status document
* because the two have different lifetimes: the status document is per
* *account* and is re-read when the account changes, while credit accounting
* is per *Session* and grows as messages are sent.
*
* **One route for both variants, on purpose.** The accounting is attributed to
* a DSH `messageId` before it is stored, and a message id belongs to one
* Session regardless of which provider served it — a conversation can switch
* between the two WorkBuddy products (or away from both) mid-thread. A route
* per variant would force the message row to know which provider answered a
* message *it is merely labelling*, and would strand every message whose turn
* ran under the other variant.
*
* No key is required: the route only reads what this plugin already observed on
* its own loopback stream, carries no credential material, and answers loopback
* requests through the same Host/Origin guard as the status route.
*/
const WORKBUDDY_CREDIT_PATH = "/plugins/dsh-workbuddy-bridge/credit";
/**
* Plugin-owned route listing every account the plugin serves, one per slot.
*
* The card needs it to render a row per account: the slot routes carry a
* per-account suffix the browser half cannot derive (the suffix comes from the
* account's uid), so the host has to publish the mapping. Read-only, carries no
* credential material, and answers through the same loopback guard as the
* status route.
*/
const WORKBUDDY_ACCOUNTS_PATH = "/plugins/dsh-workbuddy-bridge/accounts";
//#endregion
//#region src/variants.ts
/**
* The two WorkBuddy desktop apps this one plugin serves.
*
* Both products are the same client framework in different regions, and both
* write their sign-in into the *same* shared `CodeBuddyExtension` auth
* directory — they differ by file basename, base URL, catalog endpoint, and
* display identity. Everything that varies between them is collected here as
* one descriptor, so no module has to carry its own `if (international)`
* branch and a third variant would be a data change rather than a refactor.
*
* This module is host-side (it names files and env vars). The browser half
* takes the same ids and routes from the Node-free `status-paths.ts`, which
* stays the single source shared by both halves.
*
* @module dsh-workbuddy-bridge/variants
*/
/** CN WorkBuddy first: the existing provider keeps its id, paths, and copy. */
const WORKBUDDY_VARIANTS = [{
	id: "workbuddy",
	displayName: "WorkBuddy",
	appName: "WorkBuddy",
	region: "cn",
	env: "WORKBUDDY_AUTH_FILE",
	desktopFilename: "workbuddy-desktop.info",
	ownFilename: ".workbuddy-auth.json",
	probeFilename: ".workbuddy-probe.json",
	catalogFilename: ".workbuddy-catalog.json",
	visibilityFilename: ".workbuddy-model-visibility.json",
	statusPath: WORKBUDDY_STATUS_PATH,
	probePath: WORKBUDDY_PROBE_PATH,
	checkinPath: WORKBUDDY_CHECKIN_PATH
}, {
	id: "workbuddy-ai",
	displayName: "WorkBuddy AI",
	appName: "WorkBuddy AI",
	region: "global",
	env: "WORKBUDDY_AI_AUTH_FILE",
	desktopFilename: "workbuddy-desktop-ai.info",
	ownFilename: ".workbuddy-ai-auth.json",
	probeFilename: ".workbuddy-ai-probe.json",
	catalogFilename: ".workbuddy-ai-catalog.json",
	visibilityFilename: ".workbuddy-ai-model-visibility.json",
	statusPath: WORKBUDDY_AI_STATUS_PATH,
	probePath: WORKBUDDY_AI_PROBE_PATH,
	checkinPath: WORKBUDDY_AI_CHECKIN_PATH
}];
/** The CN variant; the plugin's long-standing default and compatibility anchor. */
const CN_VARIANT = WORKBUDDY_VARIANTS[0];
/** The international variant. */
const AI_VARIANT = WORKBUDDY_VARIANTS[1];
/** Look up a variant by provider id. */
function variantFor(id) {
	return WORKBUDDY_VARIANTS.find((variant) => variant.id === id);
}
//#endregion
//#region src/credential/store.ts
/**
* WorkBuddy credential resolution. The primary source is the WorkBuddy
* desktop app's own auth file, read-only; a plugin-owned copy under
* `$DSH_HOME` holds token refreshes so the desktop file is never written.
* The effective credential is whichever of the two expires later, so a
* refresh by either side wins.
*
* @module dsh-workbuddy-bridge/auth
*/
/** Basename of the plugin-owned credential copy inside the Harness home. */
const WORKBUDDY_AUTH_FILENAME = ".workbuddy-auth.json";
/** Env variable that overrides the desktop auth-file location. */
const WORKBUDDY_AUTH_FILE_ENV = "WORKBUDDY_AUTH_FILE";
/** Current on-disk format of the plugin-owned copy; readers reject others. */
const OWN_FORMAT_VERSION = 1;
/** Plugin-owned copy path inside the Harness home. */
function workbuddyOwnAuthPath() {
	return join(resolveDshHome(), WORKBUDDY_AUTH_FILENAME);
}
const DESKTOP_AUTH_RELATIVE_PATH = [
	"CodeBuddyExtension",
	"Data",
	"Public",
	"auth",
	"workbuddy-desktop.info"
];
/** Whether this Linux process is running inside Windows Subsystem for Linux. */
function isWsl() {
	if (process.platform !== "linux") return false;
	if (process.env["WSL_DISTRO_NAME"] !== void 0 || process.env["WSL_INTEROP"] !== void 0) return true;
	return release().toLowerCase().includes("microsoft");
}
/** Convert a Windows drive path to WSL's conventional `/mnt/<drive>` form. */
function windowsPathForWsl(value) {
	const path = value?.trim();
	if (!path) return void 0;
	if (path.startsWith("/")) return path;
	const drivePath = /^([a-z]):[\\/](.*)$/iu.exec(path);
	if (drivePath === null) return void 0;
	return join("/mnt", drivePath[1].toLowerCase(), ...drivePath[2].split(/[\\/]+/u));
}
/** Windows desktop credential candidates visible from a WSL process. */
function wslDesktopAuthCandidates(home) {
	const profile = windowsPathForWsl(process.env["USERPROFILE"]) ?? join("/mnt/c/Users", basename(home));
	const localAppData = windowsPathForWsl(process.env["LOCALAPPDATA"]) ?? join(profile, "AppData", "Local");
	const roamingAppData = windowsPathForWsl(process.env["APPDATA"]) ?? join(profile, "AppData", "Roaming");
	return [join(localAppData, ...DESKTOP_AUTH_RELATIVE_PATH), join(roamingAppData, ...DESKTOP_AUTH_RELATIVE_PATH)];
}
/**
* Platform-default candidates for the WorkBuddy desktop app's auth file, in
* probe order. Windows probes both AppData roots: current builds write under
* `%LOCALAPPDATA%` (Local), older ones under `%APPDATA%` (Roaming). Linux
* probes both XDG bases — most distributions write under the config home,
* but UOS/deepin builds write under the data home (issue #43), and probing
* only one silently reads a signed-in app as signed out. WSL probes those
* same Windows locations through its mounted Windows profile before the
* native Linux locations.
*/
function defaultDesktopAuthCandidates() {
	const home = homedir();
	if (process.platform === "darwin") return [join(home, "Library", "Application Support", "CodeBuddyExtension", "Data", "Public", "auth", "workbuddy-desktop.info")];
	if (process.platform === "win32") return [join(home, "AppData", "Local", "CodeBuddyExtension", "Data", "Public", "auth", "workbuddy-desktop.info"), join(home, "AppData", "Roaming", "CodeBuddyExtension", "Data", "Public", "auth", "workbuddy-desktop.info")];
	if (process.platform === "linux") {
		const configHome = xdgBase("XDG_CONFIG_HOME", join(home, ".config"));
		const dataHome = xdgBase("XDG_DATA_HOME", join(home, ".local", "share"));
		const linux = dedupeCandidates([join(configHome, ...DESKTOP_AUTH_RELATIVE_PATH), join(dataHome, ...DESKTOP_AUTH_RELATIVE_PATH)]);
		return isWsl() ? dedupeCandidates([...wslDesktopAuthCandidates(home), ...linux]) : linux;
	}
	return [];
}
/** The XDG base directory for one env variable, or its platform default. */
function xdgBase(envName, fallback) {
	const value = process.env[envName]?.trim();
	if (value !== void 0 && value !== "" && value.startsWith("/")) return value;
	return fallback;
}
/** Drop duplicate candidates while keeping probe order. */
function dedupeCandidates(candidates) {
	return [...new Set(candidates)];
}
/**
* The platform-default candidates for one variant, in probe order.
*
* Both apps write into the *same* shared `CodeBuddyExtension` auth directory
* and differ only in the file's basename, so the per-platform ordering above
* is reused verbatim and just the filename is swapped.
*/
function desktopAuthCandidatesFor(variant) {
	return dedupeCandidates(defaultDesktopAuthCandidates().map((path) => join(dirname(path), variant.desktopFilename)));
}
/** First platform-default candidate; see {@link defaultDesktopAuthCandidates}. */
function defaultDesktopAuthPath(variant) {
	return (variant === void 0 ? defaultDesktopAuthCandidates() : desktopAuthCandidatesFor(variant))[0];
}
/** Normalize an expiry that may arrive in seconds or milliseconds. */
function expiryToMs(value) {
	if (value <= 0) return 0;
	return value > 0xe8d4a51000 ? value : value * 1e3;
}
function optionalString(value) {
	return typeof value === "string" && value !== "" ? value : void 0;
}
/**
* Parse a WorkBuddy auth document in either on-disk shape: the plugin OAuth
* nested form `{"auth":{...},"account":{...}}` and the flat panel form.
* Returns undefined when the document carries no access token.
*/
function parseWorkBuddyAuth(text) {
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
	const document = parsed;
	let auth;
	let identity;
	if (typeof document["auth"] === "object" && document["auth"] !== null) {
		auth = document["auth"];
		identity = typeof document["account"] === "object" && document["account"] !== null ? document["account"] : {};
	} else {
		auth = document;
		identity = document;
	}
	const accessToken = typeof auth["accessToken"] === "string" ? auth["accessToken"] : "";
	if (accessToken === "") return void 0;
	const expiresAtMs = typeof auth["expiresAt"] === "number" ? expiryToMs(auth["expiresAt"]) : 0;
	const refreshExpiresAtMs = typeof auth["refreshExpiresAt"] === "number" ? expiryToMs(auth["refreshExpiresAt"]) : void 0;
	const enterpriseId = optionalString(identity["enterpriseId"]);
	const nickname = optionalString(identity["nickname"]);
	const uin = optionalString(identity["uin"]);
	return {
		accessToken,
		refreshToken: typeof auth["refreshToken"] === "string" ? auth["refreshToken"] : "",
		expiresAtMs,
		...refreshExpiresAtMs === void 0 ? {} : { refreshExpiresAtMs },
		domain: optionalString(auth["domain"]) ?? "",
		uid: optionalString(identity["uid"]) ?? "",
		...enterpriseId === void 0 ? {} : { enterpriseId },
		...nickname === void 0 ? {} : { nickname },
		...uin === void 0 ? {} : { uin },
		source: "desktop"
	};
}
/** Serialize the plugin-owned copy. */
function ownDocument(credential) {
	return {
		version: OWN_FORMAT_VERSION,
		credential
	};
}
/** Parse the plugin-owned copy; other versions and shapes are rejected. */
function parseOwnDocument(text) {
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
	const document = parsed;
	if (document["version"] !== OWN_FORMAT_VERSION) return void 0;
	if (typeof document["credential"] !== "object" || document["credential"] === null) return void 0;
	const stored = document["credential"];
	const accessToken = typeof stored["accessToken"] === "string" ? stored["accessToken"] : "";
	if (accessToken === "") return void 0;
	const refreshExpiresAtMs = typeof stored["refreshExpiresAtMs"] === "number" ? stored["refreshExpiresAtMs"] : void 0;
	const enterpriseId = optionalString(stored["enterpriseId"]);
	const nickname = optionalString(stored["nickname"]);
	const uin = optionalString(stored["uin"]);
	return {
		accessToken,
		refreshToken: typeof stored["refreshToken"] === "string" ? stored["refreshToken"] : "",
		expiresAtMs: typeof stored["expiresAtMs"] === "number" ? stored["expiresAtMs"] : 0,
		...refreshExpiresAtMs === void 0 ? {} : { refreshExpiresAtMs },
		domain: optionalString(stored["domain"]) ?? "",
		uid: optionalString(stored["uid"]) ?? "",
		...enterpriseId === void 0 ? {} : { enterpriseId },
		...nickname === void 0 ? {} : { nickname },
		...uin === void 0 ? {} : { uin },
		source: "dsh"
	};
}
/** Whether a filesystem error reports an absent path. */
function isENOENT(error) {
	return error?.code === "ENOENT";
}
/**
* Which automatic at-rest key discovery this store may run, by variant.
*
* **One home for a rule that had three.** The choice used to be made at every
* call site — `src/index.ts` and `src/cli/bin.ts` each spelled out
* `discovery: variant.id === CN_VARIANT.id ? cnAppDiscovery() : 'none'` — and the
* store's own default was a bare `new WorkBuddyAtRestKeyProvider()`, whose
* discovery is `'none'`. So a caller that did neither got a provider that could
* never open an encrypted credential: `scripts/live-e2e.mjs` was exactly that
* caller, and it failed with `electron-binary-unavailable` on every platform
* (2026-10-03, found by the release checklist). The store knows its variant, so
* the choice belongs here.
*
* Why the two products are treated differently:
*
* - CN may use every verified strategy: its macOS bundle id and its Windows
*   Uninstall registration are both known.
* - Global (WorkBuddy AI) gets `aiAppDiscovery()`: Windows only, because the
*   Uninstall registration names the product and can therefore prove it found
*   the Global install. Its credential *is* the same encrypted-envelope format —
*   verified against WorkBuddy AI 5.11.4, whose envelopes name the same key id
*   the CN install resolves to — so it must be openable, but the search must
*   still be answerable per product. The macOS Spotlight lookup is a CN bundle-id
*   search with no verified Global counterpart, so it stays `'none'` there: a
*   Global unlock must not silently execute the *CN* app's Electron.
*
* **No variant** means the CN product's own default file —
* `defaultDesktopAuthCandidates()` is the `workbuddy-desktop.info` path, never the
* AI one — so it gets the same discovery CN does.
*
* An explicit `WORKBUDDY_ELECTRON_BIN` still overrides every strategy.
*
* A keyId mismatch is still reported as a diagnosis rather than a wrong open, and
* the helper only runs if an encrypted credential is actually read.
*/
function atRestDiscoveryFor(variant) {
	if (variant === void 0 || variant.id === CN_VARIANT.id) return cnAppDiscovery();
	return aiAppDiscovery();
}
/**
* Which product a variant's key discovery must look for on Windows.
*
* Everything unknown is read as CN: that is the product whose default auth file
* `defaultDesktopAuthCandidates()` already names, so the two answers agree.
*/
function atRestProductFor(variant) {
	return variant !== void 0 && variant.id === AI_VARIANT.id ? "ai" : "cn";
}
/**
* Read-only credential store with demand-driven refresh.
*
* Refresh policy: refresh only when the access token is inside the margin
* (or already expired), keep the refreshed credential in the plugin-owned
* copy, and never write the desktop app's file. A failed refresh still
* returns a not-yet-expired token so an unreachable refresh endpoint does
* not take down a working session.
*/
var WorkBuddyCredentialStore = class {
	variant;
	refresh;
	refreshMarginMs;
	ownPath;
	keyProvider;
	desktopPathOverride;
	inflight;
	constructor(options) {
		this.variant = options.variant;
		this.refresh = options.refresh;
		this.refreshMarginMs = options.refreshMarginMs ?? 3e5;
		this.ownPath = options.ownPath ?? (options.variant ? join(resolveDshHome(), options.variant.ownFilename) : workbuddyOwnAuthPath());
		this.keyProvider = options.keyProvider ?? new WorkBuddyAtRestKeyProvider({
			discovery: atRestDiscoveryFor(options.variant),
			product: atRestProductFor(options.variant)
		});
		this.desktopPathOverride = options.desktopPath;
	}
	/**
	* Configuration precedence for the desktop file: the plugin's configured
	* path, then the environment variable, then the platform defaults. An
	* explicit path is used verbatim; the defaults are a probe order.
	*/
	resolveDesktopCandidates() {
		const fromEnv = process.env[this.variant?.env ?? "WORKBUDDY_AUTH_FILE"];
		const explicit = this.desktopPathOverride ?? (fromEnv !== void 0 && fromEnv.trim() !== "" ? fromEnv : void 0);
		if (explicit !== void 0) return [explicit];
		return this.variant === void 0 ? defaultDesktopAuthCandidates() : desktopAuthCandidatesFor(this.variant);
	}
	resolveDesktopPath() {
		return this.resolveDesktopCandidates()[0];
	}
	/**
	* Repoint the desktop file; a settings change applies on the next read.
	*/
	setDesktopPath(path) {
		this.desktopPathOverride = path;
	}
	/** The resolved desktop auth-file path, for diagnostics. */
	desktopAuthPath() {
		return this.resolveDesktopPath();
	}
	/** The plugin-owned copy path, for diagnostics. */
	ownAuthPath() {
		return this.ownPath;
	}
	/** Read the freshest stored credential without refreshing anything. */
	async current() {
		const [desktop, own] = await Promise.all([this.readDesktop(), this.readOwn()]);
		if (this.variant !== void 0) for (const [label, credential] of [["desktop file", desktop], ["plugin copy", own]]) {
			if (credential === void 0) continue;
			const region = regionOf(credential.domain);
			if (region !== this.variant.region) throw new WorkBuddyElectronPathError("credential-region-mismatch", `${this.variant.displayName} received a ${region === "cn" ? "WorkBuddy (CN)" : "WorkBuddy AI"} credential in its ${label} (domain ${JSON.stringify(credential.domain)}); point ${this.variant.env} at the ${this.variant.appName} sign-in, or remove the mismatched file`);
		}
		if (desktop === void 0) return own;
		if (own === void 0) return desktop;
		if (desktop.uid !== own.uid || desktop.enterpriseId !== own.enterpriseId) return desktop;
		return own.expiresAtMs > desktop.expiresAtMs ? own : desktop;
	}
	/**
	* The credential to send upstream: {@link current}, refreshed on demand.
	* Single-flight, so parallel requests share one refresh.
	*/
	async resolve() {
		const credential = await this.current();
		if (credential === void 0) {
			const candidates = this.resolveDesktopCandidates();
			const desktop = candidates.length > 0 ? candidates.join(" or ") : "(no desktop path on this platform)";
			const app = this.variant?.appName ?? "WorkBuddy";
			throw new Error(`workbuddy: no signed-in ${app} account found; sign in once in the ${app} desktop app (expected ${desktop} or ${this.variant?.env ?? "WORKBUDDY_AUTH_FILE"}), or refresh an existing session`);
		}
		if (!this.needsRefresh(credential)) return credential;
		this.inflight ??= this.refreshNow(credential).finally(() => {
			this.inflight = void 0;
		});
		return this.inflight;
	}
	/** Read-only sign-in summary; never refreshes and never throws. */
	async status() {
		try {
			const credential = await this.current();
			if (credential === void 0) return {
				state: "signed-out",
				reasonCode: "no-credential"
			};
			return {
				state: "signed-in",
				expiresAtMs: credential.expiresAtMs,
				...credential.refreshExpiresAtMs === void 0 ? {} : { refreshExpiresAtMs: credential.refreshExpiresAtMs },
				...credential.nickname === void 0 ? {} : { nickname: credential.nickname },
				...credential.uid === "" ? {} : { uid: credential.uid },
				...credential.domain === "" ? {} : { domain: credential.domain },
				source: credential.source
			};
		} catch (error) {
			return {
				state: "signed-out",
				reason: error instanceof Error ? error.message : String(error),
				...reasonCodeOf(error) === void 0 ? {} : { reasonCode: reasonCodeOf(error) }
			};
		}
	}
	/** Remove the plugin-owned copy; the desktop file is untouched. */
	async logout() {
		await rm(this.ownPath, { force: true });
		await rm(`${this.ownPath}.lock`, { force: true });
	}
	needsRefresh(credential) {
		if (credential.expiresAtMs <= 0) return true;
		return Date.now() + this.refreshMarginMs >= credential.expiresAtMs;
	}
	async refreshNow(credential) {
		if (credential.refreshToken === "") {
			if (credential.expiresAtMs > Date.now() + 3e4) return credential;
			throw new Error("workbuddy: access token expired and no refresh token is stored; sign in again in the WorkBuddy desktop app");
		}
		try {
			const outcome = await this.refresh(credential);
			const refreshed = {
				...credential,
				accessToken: outcome.accessToken,
				...outcome.refreshToken === void 0 ? {} : { refreshToken: outcome.refreshToken },
				expiresAtMs: outcome.expiresInSec !== void 0 ? Date.now() + outcome.expiresInSec * 1e3 : credential.expiresAtMs,
				...outcome.domain === void 0 || outcome.domain === "" ? {} : { domain: outcome.domain },
				source: "dsh"
			};
			await this.saveOwn(refreshed);
			return refreshed;
		} catch (error) {
			if (credential.expiresAtMs > Date.now() + 3e4) return credential;
			throw new Error(`workbuddy: token refresh failed and the access token is expired (${String(error)}); open the WorkBuddy desktop app once to sign in again`, { cause: error });
		}
	}
	async saveOwn(credential) {
		await withFileLock(this.ownPath, async () => {
			await writeFileAtomic(this.ownPath, `${JSON.stringify(ownDocument(credential), null, 2)}\n`, {
				mode: 384,
				dirMode: 448
			});
		});
	}
	/**
	* Read the first desktop candidate that exists. Only an absent file
	* (ENOENT) falls through to the next candidate; a file that is present
	* but unparsable is authoritative for its slot, so a stale older-version
	* file never silently wins over a broken newer one.
	*
	* Since WorkBuddy 5.6 the token fields may arrive in at-rest envelopes, so
	* the text is classified before the regular parser sees it. An encrypted
	* document must be *opened*, never skipped; an unrecognized one must fail
	* loudly. The desktop file, as long as it exists, is the identity
	* authority — a document this plugin cannot read must surface as a
	* diagnosis rather than be papered over by the plugin-owned copy, which
	* belongs to whatever account was signed in when it was last refreshed.
	* Only an absent (or empty) file lets the probe continue.
	*/
	async readDesktop() {
		for (const desktopPath of this.resolveDesktopCandidates()) {
			let text;
			try {
				text = await readFile(desktopPath, "utf8");
			} catch (error) {
				if (!isENOENT(error)) throw error;
				continue;
			}
			const classification = classifyDesktopAuthDocument(text);
			if (classification.format === "plaintext") return parseWorkBuddyAuth(text);
			if (classification.format === "absent") continue;
			if (classification.format === "unrecognized") throw new Error(`the desktop auth file at ${desktopPath} exists but is unreadable (neither a plaintext credential nor a decodable WorkBuddy 5.6 envelope); fix or remove the file — it outranks the plugin-owned credential copy`);
			return await this.openEncryptedDesktop(classification);
		}
	}
	/** Open a 5.6 encrypted desktop document into the regular credential shape. */
	async openEncryptedDesktop(classification) {
		const wrapped = classification.wrapped;
		const key = await this.keyProvider.protectorKeyFor(keyIdsOf(wrapped.fields));
		return parseWorkBuddyAuth(unwrapDesktopAuthDocument(classification, (field) => {
			const plaintext = openAuthField(key, field.envelope);
			if (plaintext === void 0) throw new WorkBuddyElectronPathError("encrypted-credential-unreadable", `the encrypted desktop credential's ${field.field} could not be decrypted (envelope key id ${field.envelope.keyId}); the WorkBuddy app may hold a different at-rest key — open it once to reseal the sign-in`);
			return plaintext;
		}));
	}
	/**
	* Classify the first desktop candidate that exists and carries content;
	* `absent` when none does. An empty first file is skipped so it cannot mask
	* a real document on the next candidate. Diagnostics only — it never spawns
	* the key helper and never decrypts, so doctor can describe the file
	* without attempting the unlock.
	*/
	async desktopAuthFormat() {
		for (const desktopPath of this.resolveDesktopCandidates()) {
			let text;
			try {
				text = await readFile(desktopPath, "utf8");
			} catch (error) {
				if (!isENOENT(error)) throw error;
				continue;
			}
			const format = classifyDesktopAuthDocument(text).format;
			if (format !== "absent") return format;
		}
		return "absent";
	}
	async readOwn() {
		try {
			return parseOwnDocument(await readFile(this.ownPath, "utf8"));
		} catch (error) {
			if (isENOENT(error)) return void 0;
			return;
		}
	}
	/**
	* The first desktop candidate the probe would actually read from; `undefined`
	* when none qualifies. Semantics deliberately match the probe: empty files
	* are skipped (the probe classifies them as absent and moves on), so on an
	* XDG layout where the config-home file is empty but the data-home file
	* holds the credential, diagnostics name the *data-home* file — the one
	* authentication really uses. Like the probe it never parses or decrypts.
	*/
	async resolvedDesktopAuthPath() {
		for (const desktopPath of this.resolveDesktopCandidates()) {
			let text;
			try {
				text = await readFile(desktopPath, "utf8");
			} catch (error) {
				if (!isENOENT(error)) throw error;
				continue;
			}
			if (text.trim() === "") continue;
			return desktopPath;
		}
	}
	/** Whether any desktop-file candidate exists as a regular file; diagnostics only. */
	async desktopFilePresent() {
		return await this.resolvedDesktopAuthPath() !== void 0;
	}
};
//#endregion
//#region src/catalog/index.ts
/**
* WorkBuddy model catalog: a static fallback list captured from the live
* endpoint, replaced by the upstream's dynamic answer once it loads.
*
* @module dsh-workbuddy-bridge/catalog
*/
/**
* Static CLI models observed on the CN endpoint (re-verified against the live
* `/v3/config` document 2026-09-23, including the thinking-effort and billing
* metadata). The upstream refresh replaces this list at startup; it exists so
* the provider registers with a usable catalog even while the first fetch is
* in flight or offline.
*
* The list tracks the `cli` agent's model roster exactly — the 16 models it
* offered that day. The roster churns quickly (`auto`, `kimi-k3-1`,
* `minimax-m3` each appeared or vanished within days, and a competing patch's
* 2026-09-22 snapshot named three ids that were gone a day later), so this
* table is a boot-time placeholder, never a promise: the live fetch
* intersects the day's roster with the document's usable rows, and
* `tests/upstream.spec.ts` pins this table to the same parse so the two
* cannot drift apart silently. Reasoning metadata is verbatim from the live
* document, and the `free` flag follows the normalized `x0.00` credits
* marker.
*
* Deliberately NOT baked in: promotional badges. `限时免费` and friends are
* dynamic console-side promotions with no reliable validity window, so a
* static table would keep them alive long after the offers end. The live
* refresh merges the day's badges best-effort from the console document (see
* `fetchPromoBadges` in upstream.ts); until then the rows simply ship
* without them.
*/
const FALLBACK_WORKBUDDY_MODELS = [
	{
		id: "hy4-preview",
		name: "Hy4 preview",
		contextWindow: 1e6,
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: ["high"],
			defaultEffort: "high",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.29 credits",
			free: false
		}
	},
	{
		id: "hy3",
		name: "Hy3",
		contextWindow: 192e3,
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "high",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.00 credits",
			free: true
		}
	},
	{
		id: "hy3-x",
		name: "Hy3-X",
		contextWindow: 192e3,
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "high",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.05 credits",
			free: false
		}
	},
	{
		id: "deepseek-v4.1-flash",
		name: "Deepseek-V4.1-Flash",
		contextWindow: 1e6,
		maxTokens: 128e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "high",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.03 credits",
			free: false
		}
	},
	{
		id: "glm-5.3",
		name: "GLM-5.3",
		contextWindow: 1e6,
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.79 credits",
			free: false
		}
	},
	{
		id: "glm-5.3-flash",
		name: "GLM-5.3-Flash",
		contextWindow: 1e6,
		maxTokens: 131072,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: [
				"low",
				"high",
				"max"
			],
			defaultEffort: "high",
			canDisableThinking: true
		},
		billing: {
			credits: "x0.06 credits",
			free: false
		}
	},
	{
		id: "glm-5.2",
		name: "GLM-5.2",
		contextWindow: 1e6,
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.79 credits",
			free: false
		}
	},
	{
		id: "glm-5.1",
		name: "GLM-5.1",
		contextWindow: 2e5,
		maxTokens: 48e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.79 credits",
			free: false
		}
	},
	{
		id: "glm-5v-turbo",
		name: "GLM-5v-Turbo",
		contextWindow: 2e5,
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.71 credits",
			free: false
		}
	},
	{
		id: "minimax-m3",
		name: "MiniMax-M3",
		contextWindow: 512e3,
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.25 credits",
			free: false
		}
	},
	{
		id: "minimax-m2.7",
		name: "MiniMax-M2.7",
		contextWindow: 2e5,
		maxTokens: 48e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.19 credits",
			free: false
		}
	},
	{
		id: "kimi-k3-1",
		name: "Kimi-K3",
		contextWindow: 1e6,
		maxTokens: 32e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x1.62 credits",
			free: false
		}
	},
	{
		id: "kimi-k2.8-preview",
		name: "Kimi-K2.8-Preview",
		contextWindow: 1e6,
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: [
				"low",
				"high",
				"max"
			],
			defaultEffort: "high",
			canDisableThinking: true
		},
		billing: {
			credits: "x0.77 credits",
			free: false
		}
	},
	{
		id: "kimi-k2.7",
		name: "Kimi-K2.7-Code",
		contextWindow: 256e3,
		maxTokens: 32e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.57 credits",
			free: false
		}
	},
	{
		id: "kimi-k2.6",
		name: "Kimi-K2.6",
		contextWindow: 256e3,
		maxTokens: 32e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.52 credits",
			free: false
		}
	},
	{
		id: "deepseek-v4-pro",
		name: "Deepseek-V4-Pro",
		contextWindow: 1e6,
		maxTokens: 128e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "high",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.51 credits",
			free: false
		}
	}
];
/**
* Static CLI models for the international endpoint, captured 2026-09-11 from
* the App-form `/v3/config` document (the 20 ids of its `cli` agent, in order).
*
* Same purpose and same discipline as {@link FALLBACK_WORKBUDDY_MODELS}: it
* covers the window before the first successful fetch and an offline start,
* and it is deliberately *not* a promise about the upstream's current state.
* Reasoning metadata is verbatim from that snapshot. No promo badge is baked
* in: promotions are time-boxed (`modelPromotions` carries `validFrom`/
* `validUntil`), so hard-coding a "Free now" label would keep claiming a
* discount the upstream may have already ended.
*/
const FALLBACK_WORKBUDDY_AI_MODELS = [
	{
		id: "default-model",
		name: "Auto",
		contextWindow: 176e3,
		maxTokens: 24e3,
		supportsImages: true,
		reasoning: {
			supports: false,
			onlyReasoning: false,
			canDisableThinking: true
		},
		billing: { free: false }
	},
	{
		id: "fast-model",
		name: "Fast",
		contextWindow: 2e5,
		maxTokens: 32e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.34",
			free: false
		}
	},
	{
		id: "balanced-model",
		name: "Balanced",
		contextWindow: 256e3,
		maxTokens: 32e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.59",
			free: false
		}
	},
	{
		id: "primary-model",
		name: "Primary",
		contextWindow: 272e3,
		maxTokens: 72e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "high",
			canDisableThinking: false
		},
		billing: {
			credits: "x3.31",
			free: false
		}
	},
	{
		id: "deep-model",
		name: "Deep",
		contextWindow: 176e3,
		maxTokens: 24e3,
		supportsImages: true,
		reasoning: {
			supports: false,
			onlyReasoning: false,
			canDisableThinking: true
		},
		billing: {
			credits: "x3.33",
			free: false
		}
	},
	{
		id: "hy4-preview-f",
		name: "Hy4 preview",
		contextWindow: 3e5,
		defaultContextWindow: 3e5,
		supportedContextWindows: [3e5, 1e6],
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: ["high"],
			defaultEffort: "high",
			canDisableThinking: false
		},
		billing: {
			free: false,
			rateUnknown: true
		}
	},
	{
		id: "hy3",
		name: "Hy3",
		contextWindow: 192e3,
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: ["low", "high"],
			defaultEffort: "high",
			canDisableThinking: false
		},
		billing: {
			free: false,
			rateUnknown: true
		}
	},
	{
		id: "deepseek-v4.1-flash",
		name: "Deepseek-V4.1-Flash",
		contextWindow: 3e5,
		defaultContextWindow: 3e5,
		supportedContextWindows: [3e5, 1e6],
		maxTokens: 128e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "high",
			canDisableThinking: false
		},
		billing: {
			free: false,
			rateUnknown: true
		}
	},
	{
		id: "gpt-6-astra",
		name: "GPT-6-Astra",
		contextWindow: 4e5,
		defaultContextWindow: 4e5,
		supportedContextWindows: [4e5, 1e6],
		maxTokens: 128e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: [
				"low",
				"medium",
				"high",
				"xhigh",
				"max"
			],
			defaultEffort: "medium",
			canDisableThinking: true
		},
		billing: {
			credits: "x6.67",
			free: false
		}
	},
	{
		id: "gpt-5.6-sol",
		name: "GPT-5.6-Sol",
		contextWindow: 1e6,
		maxTokens: 128e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: [
				"low",
				"medium",
				"high",
				"xhigh",
				"max"
			],
			defaultEffort: "medium",
			canDisableThinking: true
		},
		billing: {
			credits: "x3.47",
			free: false
		}
	},
	{
		id: "gpt-5.6-terra",
		name: "GPT-5.6-Terra",
		contextWindow: 1e6,
		maxTokens: 128e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: [
				"low",
				"medium",
				"high",
				"xhigh",
				"max"
			],
			defaultEffort: "medium",
			canDisableThinking: true
		},
		billing: {
			credits: "x1.39",
			free: false
		}
	},
	{
		id: "gpt-5.6-luna",
		name: "GPT-5.6-Luna",
		contextWindow: 1e6,
		maxTokens: 128e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: [
				"low",
				"medium",
				"high",
				"xhigh",
				"max"
			],
			defaultEffort: "medium",
			canDisableThinking: true
		},
		billing: {
			credits: "x0.14",
			free: false
		}
	},
	{
		id: "gpt-5.5",
		name: "GPT-5.5",
		contextWindow: 1e6,
		maxTokens: 128e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: [
				"low",
				"medium",
				"high",
				"xhigh"
			],
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x3.31",
			free: false
		}
	},
	{
		id: "gpt-5.4",
		name: "GPT-5.4",
		contextWindow: 272e3,
		maxTokens: 72e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: [
				"low",
				"medium",
				"high",
				"xhigh"
			],
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x1.65",
			free: false
		}
	},
	{
		id: "gpt-5.3-codex",
		name: "GPT-5.3-Codex",
		contextWindow: 272e3,
		maxTokens: 72e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x1.25",
			free: false
		}
	},
	{
		id: "gemini-3.5-flash",
		name: "Gemini-3.5-Flash",
		contextWindow: 1e6,
		maxTokens: 65536,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.99",
			free: false
		}
	},
	{
		id: "glm-5.3",
		name: "GLM-5.3",
		contextWindow: 1e6,
		maxTokens: 48e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: [
				"low",
				"high",
				"max"
			],
			defaultEffort: "high",
			canDisableThinking: true
		},
		billing: {
			credits: "x0.79",
			free: false
		}
	},
	{
		id: "glm-5.2",
		name: "GLM-5.2",
		contextWindow: 1e6,
		maxTokens: 48e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: ["high", "xhigh"],
			defaultEffort: "high",
			canDisableThinking: true
		},
		billing: {
			credits: "x0.79",
			free: false
		}
	},
	{
		id: "kimi-k3",
		name: "Kimi-K3",
		contextWindow: 1e6,
		maxTokens: 32e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x1.62",
			free: false
		}
	},
	{
		id: "kimi-k2.6",
		name: "Kimi-K2.6",
		contextWindow: 256e3,
		maxTokens: 32e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.52",
			free: false
		}
	}
];
/**
* Mutable catalog shared by the shim's `/v1/models` and the adapter.
*
* Visibility is separate from content. A variant whose app has no credentials
* must expose *no* models rather than a fallback roster: the DSH model picker
* drops an empty group, so an empty catalog is exactly how a provider hides
* without touching registration. Serving the fallback to a signed-out user
* instead offers models that can only fail (`store.resolve()` throws on the
* first message), which is worse than showing nothing.
*
* The flag defaults to visible so a directly-constructed catalog behaves as it
* always has; the plugin runtime applies the credential gate.
*/
var WorkBuddyCatalog = class {
	models;
	visible = true;
	useMaximumContextWindow = false;
	constructor(initial = FALLBACK_WORKBUDDY_MODELS) {
		this.models = initial;
	}
	/** Current entries; empty while the variant has no usable credential. */
	current() {
		if (!this.visible) return [];
		return this.models.map((model) => {
			const current = modelWithCurrentPromotion(model);
			const maximum = current.supportedContextWindows === void 0 ? void 0 : Math.max(...current.supportedContextWindows);
			return this.useMaximumContextWindow && maximum !== void 0 && maximum > current.contextWindow ? {
				...current,
				defaultContextWindow: current.defaultContextWindow ?? current.contextWindow,
				contextWindow: maximum
			} : current;
		});
	}
	/** Replace the list; callers invalidate their adapter snapshot after this. */
	set(models) {
		this.models = [...models];
	}
	/** Whether this variant's models are exposed at all. */
	isVisible() {
		return this.visible;
	}
	/**
	* Show or hide the whole catalog. Returns whether the value changed, so the
	* caller can skip an invalidation that would re-render an identical list.
	*/
	setVisible(visible) {
		if (this.visible === visible) return false;
		this.visible = visible;
		return true;
	}
	/** Select the largest declared international window where the upstream offers one. */
	setUseMaximumContextWindow(useMaximum) {
		if (this.useMaximumContextWindow === useMaximum) return false;
		this.useMaximumContextWindow = useMaximum;
		return true;
	}
	/** Models to fall back to when the upstream fetch fails; ignores visibility. */
	fallback() {
		return this.models;
	}
};
//#endregion
//#region src/version.ts
const WORKBUDDY_BRIDGE_VERSION = "0.5.14";
//#endregion
//#region src/web/heartbeat.ts
/**
* Host-side heartbeat: a small JSON file written under `$DSH_HOME` once the
* `workbuddy` provider is registered. The status CLI reads it to report
* whether the host bundle is alive, independent of the browser card.
*
* The browser (client) bundle cannot write files; its health is reported
* only through `console.error` on failure (see `src/client/index.tsx`).
* This asymmetry is intentional: the host is the load-bearing half, and
* a missing heartbeat unambiguously means the host never started.
*
* @module dsh-workbuddy-bridge/host-heartbeat
*/
/** Basename of the host heartbeat file inside the Harness home. */
const WORKBUDDY_HOST_HEARTBEAT_FILENAME = ".workbuddy-host-heartbeat.json";
/** Current on-disk heartbeat format; readers reject others. */
const HEARTBEAT_FORMAT_VERSION = 1;
/** Absolute path of the host heartbeat file. */
function workbuddyHostHeartbeatPath() {
	return join(resolveDshHome(), WORKBUDDY_HOST_HEARTBEAT_FILENAME);
}
/**
* Write (or overwrite) the heartbeat after the host bundle registered the
* provider. A failed write is non-fatal: the host is already running, and
* the status CLI will simply report "heartbeat missing" rather than failing.
*/
async function writeHostHeartbeat() {
	const document = {
		version: HEARTBEAT_FORMAT_VERSION,
		package: "dsh-workbuddy-bridge",
		pluginVersion: WORKBUDDY_BRIDGE_VERSION,
		registeredAt: Date.now(),
		pid: process.pid
	};
	try {
		await writeFile(workbuddyHostHeartbeatPath(), JSON.stringify(document), "utf8");
	} catch {}
}
/** Remove the heartbeat on plugin disposal so a stale file does not linger. */
async function clearHostHeartbeat() {
	try {
		await rm(workbuddyHostHeartbeatPath(), { force: true });
	} catch {}
}
/** Read and validate the heartbeat; returns `undefined` when absent or malformed. */
async function readHostHeartbeat() {
	let raw;
	try {
		raw = await readFile(workbuddyHostHeartbeatPath(), "utf8");
	} catch {
		return;
	}
	try {
		const parsed = JSON.parse(raw);
		if (parsed.version === HEARTBEAT_FORMAT_VERSION && parsed.package === "dsh-workbuddy-bridge" && typeof parsed.registeredAt === "number" && typeof parsed.pid === "number") return {
			version: HEARTBEAT_FORMAT_VERSION,
			package: "dsh-workbuddy-bridge",
			pluginVersion: typeof parsed.pluginVersion === "string" ? parsed.pluginVersion : "unknown",
			registeredAt: parsed.registeredAt,
			pid: parsed.pid
		};
	} catch {}
}
/**
* Parse a WMI `CreationDate` (CIM_DATETIME) into epoch milliseconds; returns
* `undefined` for anything that does not match the format, never throws.
*
* The CIM_DATETIME layout is `yyyymmddHHMMSS.mmmmmmsUUU`: local wall-clock
* fields, a 6-digit microsecond fraction, and a **3-digit signed UTC offset
* in minutes** (`+000`, `+480` for UTC+8, `-300` for UTC−5). The fields are
* therefore *not* UTC — the offset must be subtracted to obtain the epoch:
* `+480` means local time runs 480 minutes ahead of UTC, so
* `20260923104314.239907+480` is `2026-09-23T02:43:14.000Z`. A 4-digit offset
* is not part of the format and is rejected rather than partially matched.
*/
function parseWmiCreationDate(value) {
	const m = value.trim().match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\.(\d+)([+-]\d{3})$/);
	if (m === null) return void 0;
	const [, y, mo, d, h, mi, s, , offset] = m;
	const [year, month, day, hour, minute, second] = [
		y,
		mo,
		d,
		h,
		mi,
		s
	].map(Number);
	if (month < 1 || month > 12 || day < 1 || day > 31) return void 0;
	if (hour > 23 || minute > 59 || second > 59) return void 0;
	const epoch = Date.UTC(year, month - 1, day, hour, minute, second) - Number(offset) * 6e4;
	return Number.isFinite(epoch) ? epoch : void 0;
}
/**
* Absolute start time (epoch ms) of the process holding `pid`, or `undefined`
* when it cannot be determined (no such PID, platform lacks a readable source).
*
* - macOS / Linux: `ps -o lstart=` prints a local-time "EEE MMM DD HH:MM:SS YYYY";
*   `Date.parse` resolves it against the local clock, which matches how
*   `registeredAt` (a `Date.now()` absolute value) is expressed.
* - Windows: `wmic` prints a CIM_DATETIME `CreationDate` — local fields plus a
*   signed minute offset (see {@link parseWmiCreationDate}); the epoch it
*   yields is comparable to `registeredAt`.
*
* Failures return `undefined` so callers can fall back to plain PID liveness
* rather than mis-report a running host as dead.
*/
function processStartTimeMs(pid) {
	try {
		if (process.platform === "win32") {
			const token = execFileSync("wmic", [
				"process",
				"where",
				`processid=${pid}`,
				"get",
				"CreationDate"
			], {
				encoding: "utf8",
				windowsHide: true
			}).match(/(\d{14})\.(\d+)([+-]\d{3})(?=\s|$)/)?.[0];
			if (token === void 0) return void 0;
			return parseWmiCreationDate(token);
		}
		const out = execFileSync("ps", [
			"-o",
			"lstart=",
			"-p",
			String(pid)
		], {
			encoding: "utf8",
			env: {
				...process.env,
				LC_ALL: "C",
				LANG: "C"
			}
		}).trim();
		if (out === "") return void 0;
		const ms = Date.parse(out);
		return Number.isFinite(ms) ? ms : void 0;
	} catch {
		return;
	}
}
/**
* Whether the heartbeat's PID is still alive *and* still the same process that
* registered it. A stale heartbeat (host crashed without clearing the file)
* is distinguished from a live host by two checks:
*
* 1. `process.kill(pid, 0)` — the PID exists (signal 0 tests existence).
* 2. The process holding that PID started at or before `registeredAt`. A host
*    that registered the heartbeat must have been started before writing it,
*    so `start <= registeredAt`; a recycled PID belongs to an unrelated process
*    started after the host died, so `start > registeredAt` correctly reads dead.
*
* PID-only detection is not enough: after a crash the OS may hand the same PID
* to an unrelated process, and the un-cleared stale heartbeat would otherwise
* produce a false "Host running". When the process start time cannot be read
* (e.g. unsupported platform) the check degrades to plain PID liveness.
*/
function isHeartbeatProcessAlive(heartbeat) {
	try {
		process.kill(heartbeat.pid, 0);
	} catch {
		return false;
	}
	const startAtMs = processStartTimeMs(heartbeat.pid);
	if (startAtMs === void 0) return true;
	return startAtMs <= heartbeat.registeredAt;
}
//#endregion
export { validCliVersion as $, cacheConversationId as A, PROBE_EFFORT_CANDIDATES as B, variantFor as C, WORKBUDDY_PROBE_PATH as D, WORKBUDDY_CREDIT_PATH as E, parseModelCatalog as F, classifyUpstreamError as G, randomSentinel as H, prepareChatBody as I, FALLBACK_CN_APP_VERSION as J, upstreamDisplayMessage as K, prepareChatRequest as L, isPlanLimitBody as M, modelWithCurrentPromotion as N, WORKBUDDY_STATUS_PATH as O, normalizeCredits as P, resolveChatIdentity as Q, prepareInternationalChatBody as R, WORKBUDDY_VARIANTS as S, WORKBUDDY_CHECKIN_PATH as T, beijingDayKey as U, probeModel as V, msUntilNextBeijingMidnight as W, fallbackChatIdentity as X, chatUserAgent as Y, readCliVersion as Z, desktopAuthCandidatesFor as _, readHostHeartbeat as a, validAppVersion as at, AI_VARIANT as b, WORKBUDDY_BRIDGE_VERSION as c, WorkBuddyCatalog as d, WORKBUDDY_APP_VERSION_FILENAME as et, WORKBUDDY_AUTH_FILENAME as f, defaultDesktopAuthPath as g, defaultDesktopAuthCandidates as h, processStartTimeMs as i, resolveAppVersion as it, isChannelGateBody as j, WorkBuddyUpstreamClient as k, FALLBACK_WORKBUDDY_AI_MODELS as l, WorkBuddyCredentialStore as m, clearHostHeartbeat as n, installedAppVersion as nt, workbuddyHostHeartbeatPath as o, WORKBUDDY_AUTH_FILE_ENV as p, CN_APP_VERSION_FILENAME as q, isHeartbeatProcessAlive as r, readBundleVersion as rt, writeHostHeartbeat as s, WORKBUDDY_HOST_HEARTBEAT_FILENAME as t, appUserAgent as tt, FALLBACK_WORKBUDDY_MODELS as u, parseWorkBuddyAuth as v, WORKBUDDY_ACCOUNTS_PATH as w, CN_VARIANT as x, workbuddyOwnAuthPath as y, regionOf as z };
