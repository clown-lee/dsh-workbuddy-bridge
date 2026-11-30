import { $ as validCliVersion, A as cacheConversationId, B as PROBE_EFFORT_CANDIDATES, C as variantFor, E as WORKBUDDY_CREDIT_PATH, F as parseModelCatalog, G as classifyUpstreamError, H as randomSentinel, I as prepareChatBody, J as FALLBACK_CN_APP_VERSION, K as upstreamDisplayMessage, L as prepareChatRequest, M as isPlanLimitBody, N as modelWithCurrentPromotion, P as normalizeCredits, Q as resolveChatIdentity, R as prepareInternationalChatBody, S as WORKBUDDY_VARIANTS, U as beijingDayKey, V as probeModel, W as msUntilNextBeijingMidnight, X as fallbackChatIdentity, Y as chatUserAgent, Z as readCliVersion, _ as desktopAuthCandidatesFor, a as readHostHeartbeat, at as validAppVersion, b as AI_VARIANT, c as WORKBUDDY_BRIDGE_VERSION, d as WorkBuddyCatalog, et as WORKBUDDY_APP_VERSION_FILENAME, f as WORKBUDDY_AUTH_FILENAME, g as defaultDesktopAuthPath, h as defaultDesktopAuthCandidates, i as processStartTimeMs, it as resolveAppVersion, j as isChannelGateBody, k as WorkBuddyUpstreamClient, l as FALLBACK_WORKBUDDY_AI_MODELS, m as WorkBuddyCredentialStore, n as clearHostHeartbeat, nt as installedAppVersion, o as workbuddyHostHeartbeatPath, p as WORKBUDDY_AUTH_FILE_ENV, q as CN_APP_VERSION_FILENAME, r as isHeartbeatProcessAlive, rt as readBundleVersion, s as writeHostHeartbeat, t as WORKBUDDY_HOST_HEARTBEAT_FILENAME, tt as appUserAgent, u as FALLBACK_WORKBUDDY_MODELS, v as parseWorkBuddyAuth, w as WORKBUDDY_ACCOUNTS_PATH, x as CN_VARIANT, y as workbuddyOwnAuthPath, z as regionOf } from "./heartbeat-Bbpi9cc4.js";
import z from "@deepseek-ai/schemastery";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { withFileLock, writeFileAtomic } from "@deepseek-ai/dsh-atomic-write";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { ReasoningEffortId, resolveRetryPolicy } from "@deepseek-ai/dsh-llm";
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
//#region src/catalog/store.ts
/**
* The last catalog that actually loaded, kept per variant and per account.
*
* Both the plan (§4 "降级顺序为同版同来源的最近成功目录 → 本版内置保守目录")
* and the README promise this fallback, and without it a restart always drops
* the user to the built-in roster even when a good catalog was fetched minutes
* earlier. The built-in roster is a snapshot taken once; a fetched catalog is
* what the upstream actually serves to this account.
*
* What it deliberately is *not*:
*
* - not a cache with a freshness policy — it never prevents a fetch, it only
*   answers when a fetch cannot;
* - not shared across accounts (a different account can see a different roster
*   and different promotions), nor across variants (the CN and international
*   endpoints disagree about rates and windows for the same model id);
* - not a place for secrets: model metadata only, never a token. The account
*   key is a `uid:enterpriseId` identity already visible in the status document.
*
* @module dsh-workbuddy-bridge/catalog-store
*/
/** On-disk format this reader accepts; other versions are discarded. */
const CATALOG_FORMAT_VERSION = 1;
/** Basename of the CN variant's saved catalog inside the Harness home. */
const WORKBUDDY_CATALOG_FILENAME = ".workbuddy-catalog.json";
/** Plugin-owned saved-catalog path inside the Harness home. */
function workbuddyCatalogPath(filename = WORKBUDDY_CATALOG_FILENAME) {
	return join(resolveDshHome(), filename);
}
/** Whether a parsed value is a model row worth keeping. */
function isModel(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const row = value;
	return typeof row["id"] === "string" && row["id"] !== "" && typeof row["name"] === "string" && typeof row["contextWindow"] === "number" && Number.isFinite(row["contextWindow"]) && typeof row["maxTokens"] === "number" && Number.isFinite(row["maxTokens"]) && typeof row["supportsImages"] === "boolean";
}
/** Whether a parsed value is a saved catalog this reader can trust. */
function isSaved$1(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const entry = value;
	if (typeof entry["account"] !== "string" || entry["account"] === "") return false;
	if (typeof entry["source"] !== "string" || entry["source"] === "") return false;
	if (typeof entry["fetchedAtMs"] !== "number" || !Number.isFinite(entry["fetchedAtMs"])) return false;
	const models = entry["models"];
	if (!Array.isArray(models) || models.length === 0) return false;
	return models.every(isModel);
}
/**
* The last successful catalog per account, read once and written atomically.
*
* Malformed content reads as "nothing saved" rather than throwing: this file
* is an optimization for the offline and first-seconds cases, and a corrupt one
* must never be able to stop the plugin from serving models.
*/
var WorkBuddyCatalogStore = class {
	path;
	entries;
	constructor(options = {}) {
		this.path = typeof options === "string" ? options : options.path ?? workbuddyCatalogPath();
	}
	/** Resolved state-file path, for the CLI and tests. */
	filePath() {
		return this.path;
	}
	load() {
		if (this.entries !== void 0) return this.entries;
		const entries = {};
		if (existsSync(this.path)) try {
			const parsed = JSON.parse(readFileSync(this.path, "utf8"));
			if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
				const document = parsed;
				const raw = document["version"] === CATALOG_FORMAT_VERSION ? document["entries"] : void 0;
				if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
					for (const [key, value] of Object.entries(raw)) if (isSaved$1(value)) entries[key] = value;
				}
			}
		} catch {}
		this.entries = entries;
		return entries;
	}
	/** The saved catalog for one account, or `undefined` when there is none. */
	get(account) {
		const entry = this.load()[account];
		return entry === void 0 ? void 0 : entry;
	}
	/**
	* Remember a catalog for an account, replacing whatever was saved before.
	*
	* A failed write is swallowed: the plugin has already served these models,
	* and losing the *memory* of them is not worth surfacing.
	*/
	set(account, catalog) {
		const entries = this.load();
		entries[account] = {
			account,
			...catalog
		};
		this.persist();
	}
	/** Forget one account's catalog — used when that account signs out. */
	delete(account) {
		const entries = this.load();
		if (!(account in entries)) return;
		delete entries[account];
		this.persist();
	}
	persist() {
		const directory = dirname(this.path);
		try {
			if (!existsSync(directory)) mkdirSync(directory, { recursive: true });
			const document = {
				version: CATALOG_FORMAT_VERSION,
				entries: this.load()
			};
			const temporary = resolve(`${this.path}.tmp`);
			writeFileSync(temporary, `${JSON.stringify(document, null, 2)}\n`, { mode: 384 });
			renameSync(temporary, this.path);
		} catch {}
	}
};
//#endregion
//#region src/catalog/visibility.ts
/**
* Per-account model-visibility preferences: which models the signed-in account
* has hidden from the DSH model picker (issue #36).
*
* A hidden-*id* list, deliberately not an enabled whitelist: a new account and a
* model the upstream adds both start visible, and an id that temporarily
* disappears from the catalog is kept — when the model returns it stays hidden
* until this account says otherwise. Entries are also kept across sign-outs, so
* returning to an account restores exactly what it left.
*
* One file per variant (the two endpoints share model ids but never
* preferences), keyed by the same `uid:enterpriseId` identity the saved
* catalogs and probe records use. Not a place for secrets: model-id strings
* only, never a token, and never written into the desktop auth file or the
* plugin-owned credential copy — hiding a model is a picker preference, not
* credential state.
*
* Why a plugin-owned file rather than a settings section: the settings sections
* are statically-typed schemastery objects, and `settings.yaml` is account-global
* — a per-uid dynamic map fits neither without weakening the schema or mixing
* one account's preferences into another's config. The saved-catalog and probe
* stores already persist per-account data this way, so this store follows them:
* version-tagged document, atomic write with `0o600`, and a malformed file that
* reads as "nothing saved" rather than throwing.
*
* @module dsh-workbuddy-bridge/visibility-store
*/
/** On-disk format this reader accepts; other versions are discarded. */
const VISIBILITY_FORMAT_VERSION = 1;
/** Basename of the CN variant's visibility file inside the Harness home. */
const WORKBUDDY_VISIBILITY_FILENAME = ".workbuddy-model-visibility.json";
/** Plugin-owned visibility-file path inside the Harness home. */
function workbuddyVisibilityPath(filename = WORKBUDDY_VISIBILITY_FILENAME) {
	return join(resolveDshHome(), filename);
}
/**
* Whether a parsed value is a saved preference entry this reader can trust.
*
* The list is read from `hidden`, falling back to `disabled`: that was the
* field's first name and the file format never bumped a version for the rename,
* so a file written by an older build still parses instead of silently reading
* as "nothing hidden".
*/
function isSaved(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const entry = value;
	if (typeof entry["account"] !== "string" || entry["account"] === "") return false;
	if (typeof entry["updatedAtMs"] !== "number" || !Number.isFinite(entry["updatedAtMs"])) return false;
	const list = entry["hidden"] ?? entry["disabled"];
	if (!Array.isArray(list)) return false;
	return list.every((id) => typeof id === "string" && id !== "");
}
/** Normalize one parsed entry: pick the list up from either field name. */
function normalize(value) {
	return {
		account: value.account,
		hidden: value.hidden ?? value.disabled ?? [],
		updatedAtMs: value.updatedAtMs
	};
}
/**
* The per-account hidden-model lists, read once and written atomically.
*
* Unlike the saved-catalog store, a failed *write* propagates: the caller
* reports it to the user rather than answering "hidden" for a preference that
* did not persist. Reads stay forgiving — a corrupt or unreadable file is
* "nothing hidden", which only ever shows models the account can still pick.
*/
var WorkBuddyVisibilityStore = class {
	path;
	accounts;
	constructor(options = {}) {
		this.path = typeof options === "string" ? options : options.path ?? workbuddyVisibilityPath();
	}
	/** Resolved state-file path, for the CLI and tests. */
	filePath() {
		return this.path;
	}
	load() {
		if (this.accounts !== void 0) return this.accounts;
		const accounts = {};
		if (existsSync(this.path)) try {
			const parsed = JSON.parse(readFileSync(this.path, "utf8"));
			if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
				const document = parsed;
				const raw = document["version"] === VISIBILITY_FORMAT_VERSION ? document["accounts"] : void 0;
				if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
					for (const [key, value] of Object.entries(raw)) if (isSaved(value)) accounts[key] = normalize(value);
				}
			}
		} catch {}
		this.accounts = accounts;
		return accounts;
	}
	/** The model ids one account has hidden; empty when it never hid any. */
	hidden(account) {
		return this.load()[account]?.hidden ?? [];
	}
	/**
	* Show or hide one model for one account, persisting before committing.
	*
	* Re-enabling (showing) the last hidden model removes the account's entry
	* entirely — an absent entry and an empty list mean the same thing
	* (everything visible), and the file should not accumulate empty buckets.
	* Throws when the write fails, leaving the in-memory state untouched so a
	* re-read cannot lie about what was persisted.
	*/
	setVisible(account, model, visible) {
		const current = this.load()[account]?.hidden ?? [];
		const next = visible ? current.filter((id) => id !== model) : [.../* @__PURE__ */ new Set([...current, model])];
		const accounts = { ...this.load() };
		if (next.length === 0) delete accounts[account];
		else accounts[account] = {
			account,
			hidden: next,
			updatedAtMs: Date.now()
		};
		this.persist(accounts);
		this.accounts = accounts;
	}
	persist(accounts) {
		const directory = dirname(this.path);
		if (!existsSync(directory)) mkdirSync(directory, { recursive: true });
		const document = {
			version: VISIBILITY_FORMAT_VERSION,
			accounts
		};
		const temporary = resolve(`${this.path}.tmp`);
		writeFileSync(temporary, `${JSON.stringify(document, null, 2)}\n`, { mode: 384 });
		renameSync(temporary, this.path);
	}
};
//#endregion
//#region src/probe/efforts.ts
/** The resolution for a model that does not reason: no switch, nothing to detect. */
const NO_SWITCH = {
	efforts: [],
	source: "none",
	detectable: false,
	canDisable: false
};
/**
* Resolve one model's thinking-level switch.
*
* @param info - the catalog row, whose `reasoning` block carries any declaration.
* @param observed - this account's recorded detection for the model, if any.
*/
function resolveEfforts(info, observed) {
	const reasoning = info.reasoning;
	if (reasoning === void 0 || reasoning.supports !== true) return NO_SWITCH;
	const declared = reasoning.supportedEfforts;
	if (declared !== void 0 && declared.length > 0) return {
		efforts: declared,
		source: "declared",
		detectable: false,
		canDisable: reasoning.canDisableThinking === true
	};
	if (observed?.validation === "validating" && observed.efforts.length > 0) return {
		efforts: observed.efforts,
		source: "observed",
		detectable: true,
		canDisable: false
	};
	return {
		efforts: [],
		source: "none",
		detectable: true,
		canDisable: false
	};
}
/**
* The level a switchable model defaults to, or undefined when it has no switch.
*
* **Why this is not simply the upstream's `defaultEffort`.** The host's model
* picker adds a "Default" item — "follow whatever the provider does" — exactly
* when a model reports no default; reporting one is what removes that item. The
* upstream's own answer is used whenever it names a level the offered set
* contains, because that is the only defensible source: it is what the provider
* itself would do with no `reasoning_effort` on the wire.
*
* `high` backs it up otherwise, and the asymmetry is deliberate. A row can
* declare a set while naming no default, and a stale `defaultEffort` can name a
* level a narrower declared set no longer offers (`defaultEffort: 'low'` beside
* `supportedEfforts: ['high']`). Both leave the level unpinned, and the chosen
* behaviour is to pin it anyway: a wrong-but-explicit level is a one-click fix
* in the picker, while a silent "follow the provider" is not even visible.
*
* The fallback therefore never strays outside the offered set. A model whose set
* excludes `high` falls back to its first offered level — naming a level the
* model cannot accept would make every request that omits an effort fail
* `UNSUPPORTED_REASONING_EFFORT`, which is the failure the `reasoning-merge`
* specs exist to prevent.
*
* @param info - the catalog row, whose `reasoning.defaultEffort` may name one.
* @param offered - the offered levels, in order; the answer is always a member.
* @returns a member of `offered`, or undefined when nothing is offered.
*/
function resolveDefaultEffort(info, offered) {
	if (offered.length === 0) return void 0;
	const declared = info.reasoning?.defaultEffort;
	if (declared !== void 0 && offered.includes(declared)) return declared;
	return offered.includes("high") ? "high" : offered[0];
}
//#endregion
//#region src/llm/loopback.ts
/**
* Shared loopback gates for the plugin's local HTTP surfaces: the loopback
* shim and the same-origin web-status route. Both are only ever meant to be
* addressed through the machine's loopback interface.
*
* @module dsh-workbuddy-bridge/loopback
*/
/** Loopback hostnames a local plugin surface may be addressed by. */
const LOOPBACK_HOSTS = /* @__PURE__ */ new Set([
	"127.0.0.1",
	"localhost",
	"[::1]"
]);
/** Strip the optional :port from a Host header value, IPv6-bracket aware. */
function hostnameOfHost(host) {
	let hostname = host.trim().toLowerCase();
	if (hostname.startsWith("[")) {
		const end = hostname.indexOf("]");
		return end === -1 ? hostname : hostname.slice(0, end + 1);
	}
	const colon = hostname.lastIndexOf(":");
	if (colon !== -1 && !hostname.slice(0, colon).includes(":") && /^\d+$/.test(hostname.slice(colon + 1))) hostname = hostname.slice(0, colon);
	return hostname;
}
/**
* The request's Host header must name the loopback interface. A DNS-rebinding
* page (attacker domain re-resolved to 127.0.0.1) sends its own domain in
* Host, so this check drops those before any routing happens.
*/
function hostIsLoopback(host) {
	if (host === void 0 || host.trim() === "") return false;
	return LOOPBACK_HOSTS.has(hostnameOfHost(host));
}
/**
* A browser-sent Origin (present header) must be loopback. Non-browser
* clients (the plugin's own fetch calls) send no Origin at all and pass.
*/
function originIsLoopback(origin) {
	if (origin === void 0 || origin.trim() === "") return true;
	try {
		const { hostname } = new URL(origin);
		return LOOPBACK_HOSTS.has(hostname) || hostname === "::1";
	} catch {
		return false;
	}
}
//#endregion
//#region src/llm/shim.ts
/**
* Loopback OpenAI-compatible endpoint. The pi-ai provider points here; the
* shim applies the WorkBuddy wire quirks (forced streaming, string
* `tool_choice`, CLI-shaped headers) and forwards to the real upstream.
* It binds 127.0.0.1 only and never serves another interface.
*
* Inbound hardening: the loopback bind alone is not a trust boundary (any
* local process or a DNS-rebinding page can reach 127.0.0.1), so every
* request must carry a loopback Host header, browser-sent Origins must be
* loopback, chat POSTs must be application/json, and the Authorization
* header must carry the shim's per-process shared secret. The plugin's
* own client satisfies all four by construction; local attackers cannot
* read the secret out of the plugin process's memory.
*
* @module dsh-workbuddy-bridge/shim
*/
const REQUEST_BODY_LIMIT = 67108864;
/** Opaque DSH session key on the authenticated adapter-to-shim hop only. */
const CACHE_SESSION_HEADER = "x-workbuddy-cache-session";
/**
* Pull the response id and `credit` out of one SSE `data:` payload.
*
* WorkBuddy's OpenAI-compatible stream reports what a message cost as an extra
* `credit` member beside the standard token buckets on the final usage frame
* (measured: `glm-5.3` answering 900 tokens reported `credit: 0.51`). The
* member is not part of the OpenAI schema, so it is read defensively off the
* parsed object rather than through any typed shape, and every frame without a
* usable number is skipped.
*
* @param payload - the text after `data: ` on one frame.
* @returns the response id and credit, or undefined when this frame carries none.
*/
function readCreditFrame(payload) {
	if (payload === "" || payload.startsWith("[DONE]")) return void 0;
	let parsed;
	try {
		parsed = JSON.parse(payload);
	} catch {
		return;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
	const frame = parsed;
	const id = typeof frame["id"] === "string" ? frame["id"] : "";
	if (id === "") return void 0;
	const usage = frame["usage"];
	if (typeof usage !== "object" || usage === null || Array.isArray(usage)) return void 0;
	const credit = usage["credit"];
	if (typeof credit !== "number" || !Number.isFinite(credit) || credit < 0) return void 0;
	return {
		id,
		credit
	};
}
/**
* Split a raw chunk into complete SSE `data:` payloads, carrying the trailing
* partial line into the next chunk.
*
* A TCP read boundary lands wherever it likes — mid-JSON, mid-line — so
* scanning each chunk on its own would parse a truncated object and drop the
* very frame that carries the cost. The remainder is returned for the caller to
* prepend.
*
* @param carry - bytes left over from the previous chunk.
* @param chunk - the bytes just read.
* @returns the complete payloads, and the new carry.
*/
function readCreditChunk(carry, chunk) {
	const lines = (carry + chunk).split("\n");
	const carryOver = lines.pop() ?? "";
	const payloads = [];
	for (const line of lines) {
		const trimmed = line.trimEnd();
		if (!trimmed.startsWith("data:")) continue;
		payloads.push(trimmed.slice(5).trim());
	}
	return {
		payloads,
		carry: carryOver
	};
}
/** Chat-completion POSTs must carry a JSON body type (simple-request CSRF drops here). */
function isJsonContentType(req) {
	const type = req.headers["content-type"];
	return typeof type === "string" && type.trim().toLowerCase().startsWith("application/json");
}
/** HTTP status each upstream failure class surfaces as. */
const KIND_STATUS = {
	hard_credit: 402,
	soft_rate: 429,
	session_dead: 401,
	not_found: 502,
	server: 502,
	client: 400
};
/**
* What to do when the gateway refuses a request on content (code `11-128`).
*
* Two actions only, and the copy keeps the code spelled `11-128` so that the
* guidance itself, echoed back into a later request, cannot re-arm the gate.
* No status digits (see {@link failureMessage}) and no retry advice: retrying
* the same poisoned conversation reproduces the refusal.
*
* The running version rides along (issue #30): the same symptom reaches users
* on two very different layers — an install older than the fix, and a residual
* trigger after it — and without the version the user cannot tell which layer
* they are on, so the first thing they check is their account.
*/
function channelGateHint() {
	return ` — 渠道校验拦截（11-128）。请新开会话重试；若持续出现，先更新插件（当前 ${WORKBUDDY_BRIDGE_VERSION}） / blocked by channel verification (11-128): start a new conversation, and update the plugin if it persists (running ${WORKBUDDY_BRIDGE_VERSION})`;
}
/**
* What to do when the account's plan excludes the requested model (issue #24).
*
* No retry advice, because no retry can help: the model is not on this tier,
* and only picking a different model succeeds. The upstream's own
* `displayMsg` ("Your account type does not support this model.") says what is
* wrong but not what to do, which is the gap this fills.
*/
const PLAN_LIMIT_HINT = " — 当前账号套餐不包含这个模型（11158），请换用其他模型 / your plan does not include this model (11158): pick another one";
function writeJson(res, status, body) {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"Content-Type": "application/json",
		"Content-Length": Buffer.byteLength(payload)
	});
	res.end(payload);
}
function writeOpenAIError(res, status, kind, message) {
	writeJson(res, status, { error: {
		message,
		type: kind,
		code: kind
	} });
}
/**
* The one-line reason a failed upstream request is reported with.
*
* The host does not read our HTTP status to classify a failure: `dsh-llm-pi-ai`
* matches the **message text** (`if (/\b(?:401|403)\b/.test(message)) return
* "AUTH"`), and the chat UI then replaces whatever we wrote with
* "API key is invalid". So a status may only appear here when the failure
* really is an authentication one; every other class keeps its digits out, or
* a restricted account or a rejected prompt reaches the user as a bad key.
*
* The upstream's own `displayMsg` wins over the raw body: it is the sentence
* written for a human ("账号存在异常行为，已被限制使用"), while the body is a JSON
* document whose `msg` is often a machine phrase such as `request illegal`.
*
* The channel-gate code (`11-128`) appends {@link channelGateHint}: its raw
* body is `{"message":"请求被拦截，请重新发送","type":"client","code":"client"}`,
* which on its own reads as a transient hiccup the user should simply retry —
* the two actions that actually help (a new conversation; update the plugin)
* are not guessable from it. A plan-limit refusal (`11158`) appends
* {@link PLAN_LIMIT_HINT} for the same reason: the fix is "pick another model",
* which the upstream copy does not say.
*/
function failureMessage(result) {
	const reason = upstreamDisplayMessage(result.message) ?? result.message.slice(0, 400);
	const head = `workbuddy upstream ${result.kind}`;
	const line = result.kind === "session_dead" ? `${head} (http ${result.status}): ${reason}` : `${head}: ${reason}`;
	const gated = isChannelGateBody(result.message) ? `${line}${channelGateHint()}` : line;
	return isPlanLimitBody(result.message) ? `${gated}${PLAN_LIMIT_HINT}` : gated;
}
/** Read a request body with a size cap; over-limit bodies fail the request. */ function readBody$1(req) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		req.on("data", (chunk) => {
			size += chunk.length;
			if (size > REQUEST_BODY_LIMIT) {
				reject(/* @__PURE__ */ new Error("request body too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => resolve(Buffer.concat(chunks)));
		req.on("error", reject);
	});
}
/**
* Start the loopback endpoint. Requests carry any bearer; the loopback bind
* is the boundary, and the upstream credential comes from the store alone.
*/
function createWorkBuddyShim(options) {
	const { store, client, catalog, observeCredit } = options;
	const logger = options.logger;
	const SHARED_SECRET = randomBytes(32).toString("base64url");
	/** Constant-time bearer check; absent or mismatched bearers are rejected. */
	function bearerOk(req) {
		const header = req.headers.authorization;
		if (typeof header !== "string") return false;
		const match = /^Bearer\s+(.+)$/i.exec(header.trim());
		if (match === null) return false;
		const presented = match[1];
		const expected = SHARED_SECRET;
		const a = Buffer.from(presented);
		const b = Buffer.from(expected);
		if (a.length !== b.length) return false;
		return timingSafeEqual(a, b);
	}
	const server = createServer((req, res) => {
		handle(req, res);
	});
	const ready = new Promise((resolve, reject) => {
		server.once("listening", () => resolve());
		server.once("error", reject);
	});
	server.listen(0, "127.0.0.1");
	const baseUrl = () => {
		const address = server.address();
		if (address === null || typeof address === "string") throw new Error("workbuddy shim has no listening address");
		return `http://127.0.0.1:${address.port}`;
	};
	async function handle(req, res) {
		try {
			if (!hostIsLoopback(req.headers.host)) {
				writeOpenAIError(res, 403, "host_not_allowed", "Host header must name the loopback interface");
				return;
			}
			if (!originIsLoopback(req.headers.origin)) {
				writeOpenAIError(res, 403, "origin_not_allowed", "Origin must be a loopback origin");
				return;
			}
			if (!bearerOk(req)) {
				writeOpenAIError(res, 401, "unauthorized", "missing or invalid Authorization bearer");
				return;
			}
			const url = req.url ?? "/";
			if (req.method === "GET" && (url === "/healthz" || url === "/healthz/")) {
				writeJson(res, 200, { ok: true });
				return;
			}
			if (req.method === "GET" && (url === "/v1/models" || url === "/v1/models/")) {
				writeJson(res, 200, {
					object: "list",
					data: catalog.current().map((model) => ({
						id: model.id,
						object: "model",
						created: 0,
						owned_by: "workbuddy"
					}))
				});
				return;
			}
			if (req.method === "POST" && (url === "/v1/chat/completions" || url === "/v1/chat/completions/")) {
				await chatCompletions(req, res);
				return;
			}
			writeOpenAIError(res, 404, "not_found", `no such route: ${req.method} ${url}`);
		} catch (error) {
			if (!res.headersSent) writeOpenAIError(res, 500, "internal", String(error));
			else res.end();
		}
	}
	async function chatCompletions(req, res) {
		if (!isJsonContentType(req)) {
			writeOpenAIError(res, 415, "unsupported_media_type", "Content-Type must be application/json");
			return;
		}
		let credential;
		try {
			credential = await store.resolve();
		} catch (error) {
			writeOpenAIError(res, 401, "not_signed_in", String(error));
			return;
		}
		const raw = (await readBody$1(req)).toString("utf8");
		const prepared = prepareChatRequest(raw);
		const conversationId = cacheConversationId(credential, prepared.model, req.headers[CACHE_SESSION_HEADER]);
		const controller = new AbortController();
		req.on("close", () => controller.abort());
		const result = await client.chatStream(credential, prepared.body, controller.signal, conversationId);
		if (!result.ok) {
			writeOpenAIError(res, KIND_STATUS[result.kind], result.kind, failureMessage(result));
			return;
		}
		res.writeHead(200, {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-cache",
			Connection: "keep-alive",
			"X-Accel-Buffering": "no"
		});
		let sawDone = false;
		/**
		* Bytes of the frame currently being read.
		*
		* The cost arrives on the last usage frame, and that frame is exactly the
		* one a TCP read boundary is most likely to split: parsing each chunk in
		* isolation would drop it. Complete lines are accumulated into `carry` and
		* only whole `data:` payloads are inspected.
		*/
		let carry = "";
		/** The last cost observed for this response; reported once, at the end. */
		let observed;
		/**
		* Decodes the byte stream without splitting a multi-byte character across
		* chunks.
		*
		* `chunk.toString('utf8')` would turn a character straddling a read
		* boundary into U+FFFD, and since answers routinely contain Chinese that is
		* not hypothetical. A mangled frame fails `JSON.parse` and is dropped —
		* which for the frame carrying the cost would mean a message silently
		* losing its label.
		*/
		const decoder = new StringDecoder("utf8");
		const body = Readable.fromWeb(result.response.body);
		body.on("data", (chunk) => {
			if (chunk.includes("[DONE]")) sawDone = true;
			if (observeCredit === void 0) return;
			const read = readCreditChunk(carry, decoder.write(chunk));
			carry = read.carry;
			for (const payload of read.payloads) {
				const frame = readCreditFrame(payload);
				if (frame !== void 0) observed = frame;
			}
		});
		body.on("error", (error) => {
			logger?.warn("dsh-workbuddy-bridge: upstream stream failed mid-flight", error);
			if (!sawDone && res.writable) res.end("data: [DONE]\n\n");
		});
		body.on("end", () => {
			if (observeCredit !== void 0 && observed !== void 0) observeCredit(observed.id, observed.credit);
		});
		body.pipe(res);
	}
	return {
		ready,
		baseUrl,
		token: () => SHARED_SECRET,
		close: () => new Promise((resolve, reject) => {
			server.close(() => resolve());
			server.closeAllConnections();
			server.once("error", reject);
		})
	};
}
//#endregion
//#region src/llm/adapter.ts
/**
* The `workbuddy` pi-ai provider: one loopback-backed adapter registered
* into the Harness LLM seam, assembled from public `dsh-llm-pi-ai`
* extension points the way `dsh-codex-connect` assembles its Codex route.
*
* @module dsh-workbuddy-bridge/adapter
*/
/** Provider route this bundle owns. */
const WORKBUDDY_PROVIDER = "workbuddy";
/** Provider idle ceiling while one stream read is outstanding. */
const WORKBUDDY_STREAM_IDLE_TIMEOUT_MS = 3e5;
/**
* Image-request budgets at the dsh-llm-pi-ai defaults; the profile type made
* them required in 0.1.1-rc.2. They bound requests to models whose catalog
* entry declares `supportsImages`; text-only models never receive images.
*
* The **retained-count** pair joined them in the 0.2.2 rc line, with the same
* defaults the host's own config schema applies: at most 50 image occurrences
* per request, overflowing 10 at a time. Both are whole-request bounds on a
* deterministic inline request version, so the route simply adopts the host's
* defaults rather than inventing tighter ones — crossing them would rewrite
* the request prefix, which this route never has a reason to do.
*/
const REQUEST_IMAGE_BUDGETS = {
	maxRequestImageBytes: 20971520,
	maxRequestImages: 50,
	imageOffloadCountQuantum: 10,
	requestImagePixelBudget: 4194304,
	requestImageMaxBytes: 1048576
};
/**
* Inert pi-ai auth plane. The workbuddy route authenticates only through the
* shim shared secret resolved per request by `resolveApiKey`, so pi-ai's own
* credential lifecycle and ambient discovery must never manufacture a
* credential for it. `PiAiAdapterOptions.auth` is required since 0.1.1-rc.2;
* every ambient question here answers "nothing stored, nothing set".
*/
const INERT_AUTH = {
	credentials: {
		async read() {},
		async list() {
			return [];
		},
		async modify() {
			throw new Error("dsh-workbuddy-bridge: the workbuddy route has no pi-ai credential lifecycle");
		},
		async delete() {}
	},
	authContext: {
		async env() {},
		async fileExists() {
			return false;
		}
	}
};
/** No per-token pricing is knowable for a subscription quota; report zero. */
const NO_COST = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0
};
/**
* The suffix appended to a model's display name so its billing rate is visible
* wherever the name is shown.
*
* The separator is a middle dot rather than a hyphen or colon: model names
* already contain hyphens (`GLM-5.3-Flash`, `Deepseek-V4-Flash`), so a hyphen
* separator would be ambiguous about where the name ends and the rate begins.
*/
const RATE_SEPARATOR = " · ";
/**
* Append the billing rate to one model's display name.
*
* The rate AND the declared promo badges ride the *name* alone: since DSH
* 0.1.2 the composer's model seat (`ModelSelect`) renders `model.name` only —
* `description` is no longer read there at all (the 0.1.1-era client rendered
* it, which is why the badges used to be visible in the seat). The `/model`
* popup renders the name too, so a separate `description` copy would either
* duplicate (rate) or vanish (badges) depending on client generation.
*
* This is display-only and cannot affect routing: the wire request is built
* from `model.id` (pi-ai's completions API sets `model: model.id`), the
* selection a picker submits is `{provider, model: id, reasoningEffort}`, and
* `dsh-llm` validates `name` as a non-empty string without comparing its
* contents. Nothing in the host resolves a model *by* name.
*/
/**
* The catalog display suffix: the billing rate followed by the declared promo
* badges (`限时免费`, `夜间折扣`), or undefined when the row carries neither.
* The badge labels are the upstream's own spellings and the host seam has no
* locale service, so non-Chinese UIs see them verbatim — accepted until the
* picker grows a localized badge slot.
*/
function displaySuffix(info) {
	const parts = [normalizeCredits(info.billing?.credits), ...info.billing?.badges ?? []].filter((part) => part !== void 0 && part !== "");
	return parts.length === 0 ? void 0 : parts.join(" · ");
}
/** Append the catalog display suffix to one model's display name. */
function withCatalogDisplay(name, info) {
	const suffix = displaySuffix(info);
	return suffix === void 0 ? name : `${name}${RATE_SEPARATOR}${suffix}`;
}
/**
* Translate a model's resolved thinking-level switch into pi-ai's
* `thinkingLevelMap` (every level pinned to its wire spelling or `null` for
* unsupported), mirroring `dsh-llm-pi-ai`'s own `resolveModelReasoning`.
*
* The *decision* of which levels a model offers is not made here — it lives in
* {@link resolveEfforts}, which the status document reads too. That sharing is
* the point: the composer's bulb is lit from the same answer the picker is
* built from, so a model cannot show a control in one place and none in the
* other. This function only reshapes that answer for pi-ai.
*
* The offered set is described internally as "verified accepted", never as
* "verified effective": acceptance proves the upstream did not reject the
* spelling, not that it changes what the model does.
*
* `off` is a picker name, not a wire spelling. It stays pinned to the literal
* `'off'` (a `null` here would remove the level from the picker entirely), and
* the shared preparation in `src/protocol/client.ts` strips that exact value
* before the request leaves the plugin — in both regions, because both
* endpoints reject it (issues #49 and #13). Selecting Off therefore means "send
* no `reasoning_effort`", and what the model then does is upstream's call.
*/
function reasoningFields(info, observed) {
	const resolved = resolveEfforts(info, observed);
	if (resolved.efforts.length === 0) return { reasoning: false };
	const efforts = resolved.efforts;
	return {
		reasoning: true,
		thinkingLevelMap: {
			off: resolved.canDisable ? "off" : null,
			minimal: null,
			low: efforts.includes("low") ? "low" : null,
			medium: efforts.includes("medium") ? "medium" : null,
			high: efforts.includes("high") ? "high" : null,
			xhigh: efforts.includes("xhigh") ? "xhigh" : null,
			max: efforts.includes("max") ? "max" : null
		}
	};
}
/** Build one pi-ai model descriptor pointing at the loopback shim. */
function toPiModel(info, baseUrl, observed, providerId = WORKBUDDY_PROVIDER) {
	return {
		id: info.id,
		name: info.name,
		api: "openai-completions",
		provider: providerId,
		baseUrl,
		input: info.supportsImages === true ? ["text", "image"] : ["text"],
		...reasoningFields(info, observed),
		cost: NO_COST,
		contextWindow: info.contextWindow,
		maxTokens: info.maxTokens,
		compat: { maxTokensField: "max_tokens" }
	};
}
/**
* Assemble the adapter. The provider's `getModels` reads the live catalog,
* and every model's `baseUrl` is re-resolved per read so the shim's
* ephemeral port applies from the first snapshot after startup.
*
* The profile is constructed by hand rather than through dsh-llm-pi-ai's
* internal `resolveProfiles()`: that helper is not part of the package's
* public export surface (root entry, `lib/` deep imports blocked by the
* exports map, `src/` not shipped), so hand-assembly is the only supported
* path and every newly required field must be adopted here explicitly —
* `modelErrors` is one such field.
*/
function createWorkBuddyAdapter(options) {
	const { shim, catalog, resolveAttachments, observe, hidden } = options;
	const providerId = options.providerId ?? "workbuddy";
	const displayName = options.displayName ?? "WorkBuddy";
	const buildModels = () => {
		const baseUrl = `${shim.baseUrl()}/v1`;
		return catalog.current().map((info) => toPiModel(info, baseUrl, observe?.(info.id), providerId));
	};
	const provider = {
		...createProvider({
			id: providerId,
			name: displayName,
			auth: { apiKey: {
				name: "WorkBuddy OAuth bearer token",
				async resolve({ credential }) {
					const apiKey = credential?.key;
					return apiKey === void 0 || apiKey.length === 0 ? void 0 : {
						auth: { apiKey },
						source: "WorkBuddy"
					};
				}
			} },
			models: buildModels(),
			api: openAICompletionsApi()
		}),
		getModels: () => buildModels()
	};
	const profile = {
		provider: providerId,
		displayName,
		streamIdleTimeoutMs: WORKBUDDY_STREAM_IDLE_TIMEOUT_MS,
		retryPolicy: resolveRetryPolicy(void 0, "dsh-workbuddy-bridge retryPolicy"),
		configuredMaxTokens: /* @__PURE__ */ new Map(),
		modelErrors: /* @__PURE__ */ new Map(),
		...REQUEST_IMAGE_BUDGETS,
		piProvider: provider
	};
	let profiles = /* @__PURE__ */ new Map([[providerId, profile]]);
	return {
		adapter: new WorkBuddyPiAiAdapter(catalog, hidden ?? (() => []), observe ?? (() => void 0), {
			profiles: () => profiles,
			auth: INERT_AUTH,
			prepareHeaders({ sessionId }, headers) {
				if (sessionId && process.env["WORKBUDDY_HY4_CACHE_AFFINITY"] !== "0") headers.set(CACHE_SESSION_HEADER, createHash("sha256").update(sessionId).digest("hex"));
				return headers;
			},
			resolveApiKey: async () => shim.token(),
			...resolveAttachments === void 0 ? {} : { resolveAttachments }
		}),
		invalidate: () => {
			profiles = /* @__PURE__ */ new Map([[providerId, profile]]);
		}
	};
}
/**
* The WorkBuddy route's adapter: `PiAiAdapter` with the billing rate folded
* into the catalog answers it returns to the DSH model pickers.
*
* `PiAiAdapter.listModels()` and `.resolveModel()` build their answers straight
* from the pi-ai descriptors, which carry no billing fact, so the rate is
* layered on here by looking the model up in the live catalog. Both overrides
* delegate to `super` and then rewrite only the display fields, so streaming,
* capability resolution, and effort mapping stay exactly as `dsh-llm-pi-ai`
* implements them.
*
* `resolveModel()` and `prepareCall()` additionally answer the *default*
* thinking level. `dsh-llm-pi-ai` can only report a default from a whole-route
* profile field (`profile.reasoning`), which cannot express one level per
* model, so the per-model answer has to be attached here. Two call sites are
* required rather than one: the picker reads `resolveModel()`, while the
* request path reads `prepareCall()`, and a default present on only one of them
* would show the user a level the wire does not actually send.
*
* A model missing from the catalog (an id the shim would serve but the last
* upstream refresh did not list) falls through with its name untouched rather
* than being dropped: catalog membership is advisory, and the seam tolerates
* serving an unlisted id.
*/
var WorkBuddyPiAiAdapter = class extends PiAiAdapter {
	catalog;
	hidden;
	observe;
	constructor(catalog, hidden, observe, options) {
		super(options);
		this.catalog = catalog;
		this.hidden = hidden;
		this.observe = observe;
	}
	/** Catalog entry for one model id, or undefined when the catalog omits it. */
	infoFor(model) {
		return this.catalog.current().find((entry) => entry.id === model);
	}
	/**
	* The default level for one model, or undefined when it has no switch.
	*
	* Derived from the *same* switch the picker is built from — `resolveEfforts`
	* with the same observation the adapter passes to `reasoningFields` — so the
	* default can never name a level this model does not offer.
	*/
	defaultEffortFor(model) {
		const info = this.infoFor(model);
		if (info === void 0) return void 0;
		const effort = resolveDefaultEffort(info, resolveEfforts(info, this.observe(model)).efforts);
		return effort === void 0 ? void 0 : ReasoningEffortId(effort);
	}
	/**
	* Attach the per-model default to an already-resolved model answer.
	*
	* Written as a rewrite of `reasoning` rather than a spread of the whole
	* answer: `reasoning.defaultEffort` must stay absent — not `undefined` — on a
	* model with no switch, because the host reads absence as "offer Default".
	*/
	withDefaultEffort(resolved) {
		const effort = this.defaultEffortFor(resolved.id);
		if (effort === void 0 || resolved.reasoning === void 0) return resolved;
		return {
			...resolved,
			reasoning: {
				...resolved.reasoning,
				defaultEffort: effort
			}
		};
	}
	async listModels(provider) {
		const models = await super.listModels(provider);
		const hidden = new Set(this.hidden());
		return models.flatMap((model) => {
			if (hidden.has(model.id)) return [];
			const info = this.infoFor(model.id);
			if (info === void 0) return [model];
			return [{
				...model,
				name: withCatalogDisplay(model.name, info)
			}];
		});
	}
	async resolveModel(provider, model, signal) {
		const resolved = await super.resolveModel(provider, model, signal);
		const info = this.infoFor(model);
		const named = info === void 0 ? resolved : {
			...resolved,
			name: withCatalogDisplay(resolved.name, info)
		};
		return this.withDefaultEffort(named);
	}
	async prepareCall(provider, model, signal) {
		const prepared = await super.prepareCall(provider, model, signal);
		return {
			...prepared,
			model: this.withDefaultEffort(prepared.model)
		};
	}
};
/** The capture log under `$DSH_HOME`; one JSON object per line. */
const CAPTURE_LOG_FILENAME = ".workbuddy-captures.jsonl";
/**
* Held across the request/response pair.
*
* A single slot is deliberate rather than a map: this is a human-driven
* diagnostic, the host serialises one turn at a time, and the cost of a
* collision (one record with another's verdict) is a re-run, not a wrong fix.
* A map would need per-request ids threaded through the client for no gain here.
*/
let pending;
/** Where the log goes right now, or `undefined` when disarmed. */
function captureTarget() {
	const fromEnv = process.env["WORKBUDDY_CAPTURE_BODY"];
	if (fromEnv !== void 0 && fromEnv.trim() !== "") return fromEnv;
	try {
		const home = resolveDshHome();
		return existsSync(join(home, ".workbuddy-capture.on")) ? join(home, CAPTURE_LOG_FILENAME) : void 0;
	} catch {
		return;
	}
}
/**
* Strip credential material before anything is written.
*
* The log is meant to be pasted into an issue. A bearer token in it would hand
* the reporter's account to whoever reads the issue, so redaction happens on the
* way in rather than being left to whoever copies the file.
*/
function redacted(headers) {
	const out = {};
	for (const [name, value] of Object.entries(headers)) {
		const lowered = name.toLowerCase();
		out[name] = lowered === "authorization" || lowered === "cookie" || lowered.includes("token") ? "[redacted]" : value;
	}
	return out;
}
/**
* A non-reversible fingerprint of the bearer token, for comparing two runs.
*
* The token itself stays out of the log, but "was this the same token?" is a real
* question when the same body and headers answer 200 on a replay and 400 from the
* host: a token refresh between the two makes them different requests. A digest
* answers it without storing the secret.
*/
function tokenFingerprint(headers) {
	const entry = Object.entries(headers).find(([name]) => name.toLowerCase() === "authorization");
	if (entry === void 0) return void 0;
	const token = entry[1].replace(/^Bearer\s+/i, "");
	if (token === "") return void 0;
	return createHash("sha256").update(token).digest("hex").slice(0, 12);
}
/**
* Remember the request that is about to leave.
*
* Called from the client's `onChatRequest` hook, i.e. after every header and the
* body are final and before the fetch — so what is recorded is what the upstream
* receives, not what the caller intended.
*/
function rememberChatRequest(url, headers, body) {
	if (captureTarget() === void 0) return;
	pending = {
		url,
		headers: redacted(headers),
		body,
		at: (/* @__PURE__ */ new Date()).toISOString(),
		token: tokenFingerprint(headers)
	};
}
/**
* The most recent request this process captured, with its verdict.
*
* Exists so a maintainer can re-send the exact refused request from **inside**
* the host process: the same body, headers and token answered 200 from a separate
* process and 400 from the host, which leaves the sending process as the only
* remaining variable.
*
* Falls back to the capture log's last line, because the in-memory slot does not
* survive a plugin reload — and a reload is exactly when the experiment is
* needed.
*/
function lastCapturedRequest() {
	if (lastRequest !== void 0) return lastRequest;
	const target = captureTarget();
	if (target === void 0 || !existsSync(target)) return void 0;
	try {
		const last = readFileSync(target, "utf8").split("\n").filter((line) => line.trim() !== "").at(-1);
		if (last === void 0) return void 0;
		const record = JSON.parse(last);
		if (typeof record.body !== "string") return void 0;
		return {
			body: record.body,
			at: record.at ?? "",
			status: record.status ?? 0,
			headers: record.headers ?? {}
		};
	} catch {
		return;
	}
}
/** Set by {@link rememberChatRequest} and refreshed by {@link recordChatOutcome}. */
let lastRequest;
/**
* Append the pending request with its verdict.
*
* `status` 0 means a transport failure. A missing pending request (a caller that
* skips the hook) writes nothing rather than inventing a record.
*/
function recordChatOutcome(status, message) {
	const target = captureTarget();
	const entry = pending;
	pending = void 0;
	if (entry !== void 0) lastRequest = {
		body: entry.body,
		at: entry.at,
		status,
		headers: entry.headers
	};
	if (target === void 0 || entry === void 0) return;
	const line = JSON.stringify({
		at: entry.at,
		url: entry.url,
		status,
		...message === void 0 ? {} : { message: message.slice(0, 400) },
		tokenFingerprint: entry.token,
		headers: entry.headers,
		bodyLength: entry.body.length,
		body: entry.body
	});
	try {
		appendFileSync(target, `${line}\n`, { mode: 384 });
	} catch {}
}
//#endregion
//#region src/llm/credit-log.ts
/**
* Per-message credit accounting, as two plain registries the Host half fills.
*
* WorkBuddy reports what a message actually cost as a `credit` field on the
* last usage frame of its OpenAI-compatible SSE stream. That number is
* **server-supplied**: the desktop app accumulates `cost.amount` stage
* increments and never multiplies tokens by the catalog's `x0.79` multiplier
* (the multiplier is display copy). So the plugin must not invent a formula —
* it observes the number where it exists.
*
* The field travels on the stream the shim already proxies, and the same
* stream carries the upstream response id (`cmb-…`) that DSH records on the
* assistant message as `source.replayState.response.responseId`. That pair is
* what makes attribution exact rather than guessed:
*
* ```text
*   SSE id + SSE usage.credit  ──►  creditLog.record(id, credit)
*                                        │
*   session/event assistant/message ─────┴──► index.set(sessionId, messageId, credit)
*        (messageId, responseId)                      │
*                                              browser row fetches by messageId
* ```
*
* Both structures are pure data with no Host dependencies, so the matching
* rules are unit-testable without a Session, a socket, or an upstream.
*
* @module dsh-workbuddy-bridge/credit-log
*/
/** How many response ids one log remembers before dropping the oldest. */
const DEFAULT_LOG_LIMIT = 512;
/**
* Bounded `responseId → credit` registry, with one-shot waiters.
*
* The waiter exists because the two writes race in principle: the shim sees the
* credit when the last SSE frame arrives, while the Session event that names
* the response id is appended when the stream settles. Either order must
* produce the same attribution, so a lookup that misses registers interest and
* is answered by the next `record` instead of silently reporting "unknown".
*/
var WorkBuddyCreditLog = class {
	limit;
	/**
	* Insertion-ordered, so eviction is FIFO. A `Map` is used rather than an
	* object because the response id is attacker-influenced text: a plain object
	* would let `__proto__` reach the prototype chain.
	*/
	credits = /* @__PURE__ */ new Map();
	/** Pending attributions, keyed by response id; each resolves at most once. */
	waiters = /* @__PURE__ */ new Map();
	constructor(limit = DEFAULT_LOG_LIMIT) {
		this.limit = limit;
	}
	/**
	* Remember what one response cost.
	*
	* A non-finite or negative value is refused rather than stored: the field is
	* remote input, and a `NaN` reaching the browser would render as `NaN` in the
	* credit label instead of being reported as unknown.
	*/
	record(responseId, credit) {
		if (responseId === "") return;
		if (!Number.isFinite(credit) || credit < 0) return;
		this.credits.delete(responseId);
		this.credits.set(responseId, credit);
		this.evict();
		const waiter = this.waiters.get(responseId);
		if (waiter !== void 0) {
			this.waiters.delete(responseId);
			waiter(credit);
		}
	}
	/** What one response cost, or undefined when it was never observed. */
	lookup(responseId) {
		return this.credits.get(responseId);
	}
	/**
	* Call `onCredit` once, when this response's credit becomes known.
	*
	* @returns a canceller; calling it after the credit landed is a no-op.
	*/
	await(responseId, onCredit) {
		const known = this.credits.get(responseId);
		if (known !== void 0) {
			onCredit(known);
			return () => {};
		}
		this.waiters.set(responseId, onCredit);
		return () => {
			if (this.waiters.get(responseId) === onCredit) this.waiters.delete(responseId);
		};
	}
	/** Drop the oldest entries until the log is inside its bound. */
	evict() {
		while (this.credits.size > this.limit) {
			const oldest = this.credits.keys().next();
			if (oldest.done === true) return;
			this.credits.delete(oldest.value);
		}
	}
};
/**
* `sessionId → messageId → credit`, the shape the browser row reads.
*
* Nested rather than a flat `messageId → credit` map so the route can answer
* one Session without shipping every Session's accounting, and so a Session's
* rows can be dropped as a unit.
*/
var WorkBuddySessionCreditIndex = class {
	perSessionLimit;
	/** Per-Session maps, each bounded independently. */
	sessions = /* @__PURE__ */ new Map();
	constructor(perSessionLimit = DEFAULT_LOG_LIMIT) {
		this.perSessionLimit = perSessionLimit;
	}
	/** Attribute one message's cost, refreshing its position in its Session. */
	set(sessionId, messageId, credit) {
		if (sessionId === "" || messageId === "") return;
		if (!Number.isFinite(credit) || credit < 0) return;
		let messages = this.sessions.get(sessionId);
		if (messages === void 0) {
			messages = /* @__PURE__ */ new Map();
			this.sessions.set(sessionId, messages);
		}
		messages.delete(messageId);
		messages.set(messageId, credit);
		while (messages.size > this.perSessionLimit) {
			const oldest = messages.keys().next();
			if (oldest.done === true) break;
			messages.delete(oldest.value);
		}
	}
	/**
	* One Session's accounting as a plain object, or an empty object when the
	* Session has none. Always an object, never undefined: the browser half then
	* needs no "no data yet" branch distinct from "no credits recorded".
	*/
	forSession(sessionId) {
		const messages = this.sessions.get(sessionId);
		if (messages === void 0) return {};
		return Object.fromEntries(messages);
	}
	/** Forget one Session's accounting, e.g. when it leaves the store. */
	delete(sessionId) {
		this.sessions.delete(sessionId);
	}
};
/**
* Read the upstream response id out of an assistant message's replay state.
*
* `replayState` is declared `unknown` on the LLM seam on purpose: it is
* adapter-private state that only the owning adapter may interpret. This walks
* it structurally and gives up quietly on anything unexpected, reading only the
* pi-ai envelope's `response.responseId` and only when it is a non-empty string.
*
* A missing id is the normal case for a non-WorkBuddy provider and for a
* message assembled from a stream that never carried one. It means "cannot
* attribute", never "costs nothing" -- which is why every caller treats
* `undefined` as a reason to do nothing rather than to record a zero.
*
* @param replayState - the message source's adapter-private state.
* @returns the upstream response id, or undefined when there is none to read.
*/
function responseIdOf(replayState) {
	if (typeof replayState !== "object" || replayState === null) return void 0;
	const response = replayState["response"];
	if (typeof response !== "object" || response === null) return void 0;
	const responseId = response["responseId"];
	return typeof responseId === "string" && responseId !== "" ? responseId : void 0;
}
/**
* Attribute one observed response cost to the message that caused it.
*
* The two halves of the key are produced by different layers and in either
* order, so this is a join rather than a straight read:
*
* - the **shim** sees `usage.credit` on the stream and knows the upstream
*   response id, but nothing about DSH's message ids;
* - the **session log** records the assistant message with its DSH `messageId`
*   and, inside `source.replayState.response.responseId`, that same id.
*
* The event normally lands *after* the stream's final frame (the message is
* appended once the stream settles), so the log usually answers immediately.
* The waiter covers the opposite interleaving instead of leaving that message
* permanently unlabelled.
*
* @param log - the variant's response-id to credit registry.
* @param index - the shared session to message to credit index.
* @param sessionId - the Session the event came from.
* @param data - the event's data payload, read structurally.
* @returns whether an attribution was made or armed.
*/
function attributeCredit(log, index, sessionId, data) {
	const message = data.message;
	const messageId = message?.id;
	if (typeof messageId !== "string" || messageId === "") return false;
	const responseId = responseIdOf(message?.source?.replayState);
	if (responseId === void 0) return false;
	const known = log.lookup(responseId);
	if (known !== void 0) {
		index.set(sessionId, messageId, known);
		return true;
	}
	log.await(responseId, (credit) => {
		index.set(sessionId, messageId, credit);
	});
	return true;
}
//#endregion
//#region src/probe/store.ts
/**
* Local record of reasoning-effort probes.
*
* What this stores is an *observation*, never a claim about the upstream: a
* model's row is only consulted when the catalog carries no explicit
* `supportedEfforts` set, and it always loses to a declared set. Every record
* carries a fingerprint of the fields the probe depended on, so a result is
* invalidated whenever the model's catalog row changes — the precedence rules
* are asserted by `tests/probe-store.spec.ts`, and the fingerprint's own input
* key order is a compatibility contract (`docs/ARCHITECTURE.md`).
*
* The file lives beside the plugin's own credential copy under `$DSH_HOME`,
* never in the desktop app's files, and carries no token, prompt, or response
* body — only model ids, effort spellings, and timestamps.
*
* @module dsh-workbuddy-bridge/probe-store
*/
/** Basename of the probe record inside the Harness home. */
const WORKBUDDY_PROBE_FILENAME = ".workbuddy-probe.json";
/**
* On-disk format this reader accepts; other versions are discarded.
*
* Version 2 nested the records under the account that produced them
* (`records[account][modelId]`), so two accounts no longer overwrite each
* other's observations for the same model. Version 1 files (flat, one record
* per model) are deliberately not migrated: they read as empty and the
* affected models are re-probed on demand, which keeps the reader free of
* half-understood compatibility paths.
*/
const PROBE_FORMAT_VERSION = 2;
/**
* How long an observation stays usable. Conservative on purpose: the plan's
* whole argument is that upstream metadata moves fast, so a result that has
* outlived its fingerprint's usefulness should not quietly keep granting a
* picker entry.
*/
const DEFAULT_TTL_MS = 12096e5;
/**
* Plugin-owned probe record path inside the Harness home.
*
* One file per variant. Same-named models exist on both endpoints (the
* international catalog repeats `glm-5.3`, `glm-5.2`, `hy3`, `kimi-k2.6`), and
* {@link fingerprintModel} covers only `id`/`reasoning`/`supportsImages` —
* never the provider — so a single shared file would let one variant's
* observation answer for the other. The paths differ; the format does not.
*/
function workbuddyProbePath(filename = WORKBUDDY_PROBE_FILENAME) {
	return join(resolveDshHome(), filename);
}
/**
* Fingerprint the catalog fields a probe depends on.
*
* Deliberately excludes display-only fields (`name`, `billing`, `contextWindow`)
* so a rename or a promo badge does not throw away a valid observation, and
* deliberately includes the whole reasoning object so any change to the
* declared shape re-probes.
*/
function fingerprintModel(info) {
	const basis = JSON.stringify({
		id: info.id,
		reasoning: info.reasoning ?? null,
		supportsImages: info.supportsImages ?? null
	});
	return createHash("sha256").update(basis).digest("hex").slice(0, 16);
}
/** Read-and-validate the documents on disk; anything malformed reads as empty. */
function readDocument(path) {
	if (!existsSync(path)) return void 0;
	let parsed;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
	const wrapped = parsed;
	if (wrapped["version"] !== PROBE_FORMAT_VERSION) return void 0;
	const records = wrapped["records"];
	if (typeof records !== "object" || records === null || Array.isArray(records)) return void 0;
	return parsed;
}
/** One record's shape check; a bad row is dropped rather than trusted. */
function isRecord(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const wrapped = value;
	const validation = wrapped["validation"];
	if (validation !== "validating" && validation !== "non-validating" && validation !== "unknown") return false;
	if (typeof wrapped["fingerprint"] !== "string") return false;
	if (typeof wrapped["probedAtMs"] !== "number" || !Number.isFinite(wrapped["probedAtMs"])) return false;
	if (typeof wrapped["pluginVersion"] !== "string") return false;
	if (typeof wrapped["account"] !== "string" || wrapped["account"] === "") return false;
	const efforts = wrapped["efforts"];
	if (!Array.isArray(efforts) || efforts.some((effort) => typeof effort !== "string")) return false;
	return true;
}
/**
* The plugin's probe records: read once, written atomically, keyed by the
* account that produced each observation, and never trusted across a
* fingerprint change or past the TTL.
*/
var WorkBuddyProbeStore = class {
	path;
	ttlMs;
	pluginVersion;
	now;
	records;
	constructor(options) {
		const opts = typeof options === "string" ? {
			path: options,
			pluginVersion: "0.0.0"
		} : options;
		this.path = opts.path ?? workbuddyProbePath();
		this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
		this.pluginVersion = opts.pluginVersion;
		this.now = opts.now ?? (() => Date.now());
	}
	/** Resolved state-file path, for the CLI and tests. */
	filePath() {
		return this.path;
	}
	load() {
		if (this.records === void 0) {
			const document = readDocument(this.path);
			const records = {};
			for (const [account, bucket] of Object.entries(document?.records ?? {})) {
				if (typeof bucket !== "object" || bucket === null || Array.isArray(bucket)) continue;
				const parsed = {};
				for (const [modelId, record] of Object.entries(bucket)) if (isRecord(record)) parsed[modelId] = record;
				records[account] = parsed;
			}
			this.records = records;
		}
		return this.records;
	}
	/**
	* The usable record for one account and model, or `undefined` when there is
	* none, it is expired, it was taken against a different catalog row, or it
	* belongs to a different account.
	*
	* @param account - the account in effect, as `uid:enterpriseId`. Records are
	*   only returned for the account that produced them.
	*/
	get(modelId, fingerprint, account) {
		const record = this.load()[account]?.[modelId];
		if (record === void 0) return void 0;
		if (record.fingerprint !== fingerprint) return void 0;
		if (record.account !== account) return void 0;
		if (this.now() - record.probedAtMs > this.ttlMs) return void 0;
		return record;
	}
	/**
	* Store one observation under the account stamped on it. Only a decisive
	* answer (`validating` / `non-validating`) replaces an existing decisive
	* record *of the same account*: a transient `unknown` must not erase
	* knowledge the user already paid for.
	*/
	set(modelId, record) {
		const records = this.load();
		const bucket = records[record.account] ?? (records[record.account] = {});
		const existing = bucket[modelId];
		if (record.validation === "unknown" && existing !== void 0 && existing.fingerprint === record.fingerprint && existing.validation !== "unknown") return;
		bucket[modelId] = record;
		this.persist();
	}
	/** Drop every record of every account; used by the card's explicit "clear" action. */
	clear() {
		this.records = {};
		this.persist();
	}
	/** Every record currently held, grouped by account, for status display. */
	all() {
		const records = this.load();
		return Object.fromEntries(Object.entries(records).map(([account, bucket]) => [account, { ...bucket }]));
	}
	/** Build a record stamped with this store's clock, version, and account. */
	record(fingerprint, validation, efforts, account) {
		return {
			fingerprint,
			validation,
			efforts: validation === "validating" ? [...efforts] : [],
			probedAtMs: this.now(),
			pluginVersion: this.pluginVersion,
			account
		};
	}
	/**
	* Write through a temporary file and rename, so a crash mid-write cannot
	* leave a half-parsed document that reads as "no records" and silently drops
	* every observation.
	*/
	persist() {
		const directory = dirname(this.path);
		try {
			if (!existsSync(directory)) mkdirSync(directory, { recursive: true });
			const document = {
				version: PROBE_FORMAT_VERSION,
				records: this.load()
			};
			const temporary = resolve(`${this.path}.tmp`);
			writeFileSync(temporary, `${JSON.stringify(document, null, 2)}\n`, { mode: 384 });
			renameSync(temporary, this.path);
		} catch {}
	}
};
//#endregion
//#region src/probe/service.ts
/**
* Serial probe runner. One instance is shared by the manual API and any
* future automatic trigger, so the two can never overlap.
*/
var WorkBuddyProbeService = class {
	options;
	queue = Promise.resolve();
	pending = /* @__PURE__ */ new Map();
	running = false;
	constructor(options) {
		this.options = options;
	}
	/** Whether a sweep is in flight right now. */
	isRunning() {
		return this.running;
	}
	/**
	* The record the adapter may use for this model, or `undefined`.
	*
	* Applies the plan's precedence (§5): a declared set always wins, so a model
	* that declares `supportedEfforts` is never answered from an observation.
	*/
	recordFor(modelId) {
		const info = this.options.catalog.current().find((model) => model.id === modelId);
		if (info === void 0) return void 0;
		if (info.reasoning?.supportedEfforts !== void 0 && info.reasoning.supportedEfforts.length > 0) return;
		const account = this.options.account();
		if (account === void 0) return void 0;
		return this.options.store.get(modelId, fingerprintModel(info), account);
	}
	/**
	* Probe one model, serially.
	*
	* The authenticated manual route supplies one-request consent after UI
	* confirmation. Other callers must pass the configured consent gate.
	* Manual consent never changes the automatic-probing configuration.
	* Explicit requests bypass historical results, but share an ongoing run.
	*/
	async probe(modelId, manualConsent = false) {
		if (!manualConsent && !this.options.consent()) return {
			state: "unavailable",
			reason: "probing is not authorized"
		};
		if (this.options.catalog.current().find((model) => model.id === modelId) === void 0) return {
			state: "unavailable",
			reason: `unknown model: ${modelId}`
		};
		const account = this.options.account();
		if (account === void 0) return {
			state: "unavailable",
			reason: "no WorkBuddy credential"
		};
		const pendingKey = JSON.stringify([account, modelId]);
		const pending = this.pending.get(pendingKey);
		if (pending !== void 0) return pending;
		const run = this.queue.then(async () => {
			const current = this.options.catalog.current().find((model) => model.id === modelId);
			if (current === void 0) return {
				state: "unavailable",
				reason: `unknown model: ${modelId}`
			};
			if (!manualConsent && !this.options.consent()) return {
				state: "unavailable",
				reason: "probing is not authorized"
			};
			if (current.reasoning?.supports !== true || (current.reasoning.supportedEfforts?.length ?? 0) > 0) return {
				state: "unavailable",
				reason: "model does not need detection"
			};
			const cached = this.recordFor(modelId);
			if (!manualConsent && cached !== void 0 && cached.validation !== "unknown") return {
				state: "ok",
				validation: cached.validation,
				efforts: cached.efforts,
				requests: 0
			};
			if (this.options.account() !== account) return {
				state: "unavailable",
				reason: "account changed before detection"
			};
			const credential = await this.options.credentials.current();
			if (credential === void 0) return {
				state: "unavailable",
				reason: "no WorkBuddy credential"
			};
			const send = this.options.send === void 0 ? (effort, signal) => this.options.client.probeEffort(credential, modelId, effort, signal) : this.options.send(modelId);
			this.running = true;
			try {
				const outcome = await probeModel({
					send,
					...this.options.sentinel === void 0 ? {} : { sentinel: this.options.sentinel }
				});
				if (this.options.account() !== account) return {
					state: "unavailable",
					reason: "account changed during detection"
				};
				const record = this.options.store.record(fingerprintModel(current), outcome.validation, outcome.efforts, account);
				this.options.store.set(modelId, record);
				if (outcome.validation === "unknown") return {
					state: "unavailable",
					reason: outcome.reason
				};
				return {
					state: "ok",
					validation: outcome.validation,
					efforts: record.efforts,
					requests: outcome.requests
				};
			} finally {
				this.running = false;
			}
		});
		this.queue = run.catch(() => void 0);
		this.pending.set(pendingKey, run);
		try {
			return await run;
		} finally {
			this.pending.delete(pendingKey);
		}
	}
};
//#endregion
//#region src/checkin/service.ts
/** How long after plugin start the first attempt runs, so it does not race the loader. */
const FIRST_ATTEMPT_DELAY_MS = 5e3;
/**
* How long after Beijing midnight the next attempt runs.
*
* A little slack, because the campaign's own day rollover is not instant on the
* gateway side and a claim fired at exactly 00:00:00 can still be answered for
* the previous day.
*/
const MIDNIGHT_SLACK_MS = 9e4;
/** One day's unattended check-in. */
var WorkBuddyCheckinService = class {
	#options;
	#now;
	#state = "idle";
	#day;
	#atMs;
	#credit;
	#streakDays;
	#activityName;
	#totalCredits;
	#error;
	#timer;
	#inflight;
	#stopped = false;
	constructor(options) {
		this.#options = options;
		this.#now = options.now ?? (() => Date.now());
		this.#day = beijingDayKey(this.#now());
	}
	/** The current answer, for the status route and the card. */
	snapshot() {
		return {
			enabled: this.#options.enabled(),
			state: this.#state,
			day: this.#day,
			...this.#atMs === void 0 ? {} : { atMs: this.#atMs },
			...this.#credit === void 0 ? {} : { credit: this.#credit },
			...this.#streakDays === void 0 ? {} : { streakDays: this.#streakDays },
			...this.#activityName === void 0 ? {} : { activityName: this.#activityName },
			...this.#totalCredits === void 0 ? {} : { totalCredits: this.#totalCredits },
			...this.#error === void 0 ? {} : { error: this.#error }
		};
	}
	/**
	* Attempt today's check-in once.
	*
	* Single-flight: the status route can be polled by an impatient card while
	* the scheduler is mid-run, and two concurrent claims would both be answered
	* `code: 0` while only one granted credit.
	* @param options - `force` re-runs even when today is already claimed.
	* @returns the answer for the day after this run.
	*/
	async run(options = {}) {
		if (this.#inflight !== void 0) return await this.#inflight;
		const work = this.#runOnce(options.force === true).finally(() => {
			this.#inflight = void 0;
		});
		this.#inflight = work;
		return await work;
	}
	/** Arm the first attempt and then the daily re-arm. */
	start() {
		if (this.#stopped) return;
		this.#arm(FIRST_ATTEMPT_DELAY_MS);
	}
	/** Cancel the pending timer; safe to call twice. */
	dispose() {
		this.#stopped = true;
		if (this.#timer !== void 0) {
			clearTimeout(this.#timer);
			this.#timer = void 0;
		}
	}
	#arm(delayMs) {
		if (this.#stopped) return;
		if (this.#timer !== void 0) clearTimeout(this.#timer);
		this.#timer = setTimeout(() => {
			this.#timer = void 0;
			this.#tick();
		}, Math.max(0, delayMs));
		this.#timer.unref?.();
	}
	async #tick() {
		if (this.#stopped) return;
		try {
			await this.run();
		} catch (error) {
			this.#options.log?.(`workbuddy check-in tick failed: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (!this.#stopped) this.#arm(msUntilNextBeijingMidnight(this.#now()) + MIDNIGHT_SLACK_MS);
	}
	async #runOnce(force) {
		const now = this.#now();
		this.#day = beijingDayKey(now);
		if (!force && !this.#options.enabled()) return this.snapshot();
		if (!force && this.#state === "claimed") return this.snapshot();
		this.#state = "checking";
		try {
			const credential = await this.#options.store.resolve();
			const campaign = await this.#options.client.fetchCheckinCampaign(credential);
			this.#absorb(campaign);
			if (!campaign.active) {
				this.#state = "inactive";
				this.#error = "the gateway is not running the check-in campaign right now";
				return this.#finish(now);
			}
			if (campaign.todayCheckedIn) {
				this.#state = "claimed";
				this.#error = void 0;
				return this.#finish(now);
			}
			const claim = await this.#options.client.claimCheckin(credential);
			const after = await this.#options.client.fetchCheckinCampaign(credential);
			this.#absorb(after);
			if (after.todayCheckedIn) {
				this.#state = "claimed";
				this.#credit = claim.credit;
				this.#error = void 0;
			} else {
				this.#state = "failed";
				this.#error = "the gateway accepted the claim but did not mark today as checked in";
			}
			return this.#finish(now);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.#state = isSignedOut(message) ? "signed-out" : "failed";
			this.#error = message.slice(0, 300);
			return this.#finish(now);
		}
	}
	#absorb(campaign) {
		this.#streakDays = campaign.streakDays;
		this.#activityName = campaign.activityName;
		this.#totalCredits = campaign.totalCredits;
	}
	#finish(nowMs) {
		this.#atMs = nowMs;
		this.#day = beijingDayKey(nowMs);
		return this.snapshot();
	}
};
/** Whether an error message says "there is no credential", rather than "the claim failed". */
function isSignedOut(message) {
	return /no credential|signed out|not signed in|missing credential/i.test(message);
}
//#endregion
//#region src/web/status.ts
/** Redact token-like content before it crosses to the browser. */
function safeMessage$2(error) {
	return (error instanceof Error ? error.message : String(error)).replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/gu, "[redacted token]").replace(/(\b(?:code|token|refresh_token|access_token)=)[^&\s]+/giu, "$1[redacted]").slice(0, 500);
}
function json$4(res, status, body) {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"Content-Type": "application/json",
		"Content-Length": Buffer.byteLength(payload)
	});
	res.end(payload);
}
/**
* The request must be addressed to the loopback interface, and a
* browser-attached Origin must be loopback too. The Host check drops
* DNS-rebinding pages (their Host is the attacker's domain, not loopback);
* the card's same-origin fetches carry no Origin and pass on Host alone.
*/
function loopbackRequest$2(req) {
	return hostIsLoopback(req.headers.host) && originIsLoopback(req.headers.origin);
}
/**
* Assemble the card's status document. Sign-in state is read-only; credit is
* a live billing answer whose failure degrades to `creditsError` rather than
* failing the whole document.
*/
async function workBuddyWebStatus(deps) {
	const authStatus = await deps.store.status();
	if (authStatus.state !== "signed-in") return {
		status: "signed-out",
		...authStatus.reason === void 0 ? {} : { reason: authStatus.reason },
		...authStatus.reasonCode === void 0 ? {} : { reasonCode: authStatus.reasonCode }
	};
	const status = {
		status: "signed-in",
		...authStatus.nickname === void 0 ? {} : { nickname: authStatus.nickname },
		...authStatus.uid === void 0 ? {} : { uid: authStatus.uid },
		...authStatus.domain === void 0 || authStatus.domain === "" ? {} : { domain: authStatus.domain },
		...authStatus.source === void 0 ? {} : { source: authStatus.source },
		...authStatus.expiresAtMs === void 0 ? {} : { expiresAt: authStatus.expiresAtMs }
	};
	const modelsField = deps.models().map((model) => {
		const rate = normalizeCredits(model.billing?.credits);
		const supported = model.supportedContextWindows ?? [];
		const maxContextWindow = supported.length > 0 ? Math.max(...supported) : void 0;
		const defaultContextWindow = model.defaultContextWindow ?? model.contextWindow;
		return {
			id: model.id,
			name: model.name,
			...model.billing?.free === true ? { free: true } : {},
			...model.billing?.badges !== void 0 && model.billing.badges.length > 0 ? { badges: model.billing.badges } : {},
			...rate === void 0 ? {} : { credits: rate },
			...model.billing?.rateUnknown === true ? { rateUnknown: true } : {},
			...typeof model.contextWindow === "number" && model.contextWindow > 0 ? { contextWindow: model.contextWindow } : {},
			...typeof defaultContextWindow === "number" && defaultContextWindow > 0 && defaultContextWindow < model.contextWindow ? { defaultContextWindow } : {},
			...maxContextWindow === void 0 || maxContextWindow <= defaultContextWindow ? {} : { maxContextWindow },
			...typeof model.maxInputTokens === "number" && model.maxInputTokens > 0 ? { maxInputTokens: model.maxInputTokens } : {}
		};
	});
	const catalog = deps.catalog?.();
	const withCatalog = catalog === void 0 ? status : {
		...status,
		catalog
	};
	const visibility = deps.visibility?.();
	const withVisibility = visibility === void 0 ? withCatalog : {
		...withCatalog,
		visibility
	};
	const statusWithModels = modelsField.length > 0 ? {
		...withVisibility,
		models: modelsField
	} : withVisibility;
	let probed = statusWithModels;
	if (deps.probe !== void 0) {
		const maximumContextWindow = deps.useMaximumContextWindow?.();
		probed = {
			...statusWithModels,
			probe: deps.probe(),
			...deps.probeKey === void 0 ? {} : { probeKey: deps.probeKey },
			...maximumContextWindow === void 0 ? {} : { useMaximumContextWindow: maximumContextWindow }
		};
	}
	try {
		const credential = await deps.store.current();
		if (credential !== void 0) {
			const credits = await deps.client.fetchCredits(credential);
			return {
				...probed,
				credits
			};
		}
	} catch (error) {
		return {
			...probed,
			creditsError: safeMessage$2(error)
		};
	}
	return probed;
}
/** The status route's request handler, extracted so tests can mount it on a bare server. */
function workBuddyStatusHandler(deps) {
	return async (req, res) => {
		if (req.method === "POST") {
			if (deps.replayCaptured === void 0) {
				json$4(res, 405, { error: "method not allowed" });
				return;
			}
			if (!loopbackRequest$2(req)) {
				json$4(res, 403, { error: "request-not-trusted" });
				return;
			}
			try {
				json$4(res, 200, await deps.replayCaptured());
			} catch (error) {
				json$4(res, 500, { error: safeMessage$2(error) });
			}
			return;
		}
		if (req.method !== "GET") {
			json$4(res, 405, { error: "method not allowed" });
			return;
		}
		if (!loopbackRequest$2(req)) {
			json$4(res, 403, { error: "request-not-trusted" });
			return;
		}
		try {
			json$4(res, 200, await workBuddyWebStatus(deps));
		} catch (error) {
			json$4(res, 500, { error: safeMessage$2(error) });
		}
	};
}
/** Mount the GET status route on an optional webServer context. */
function registerWorkBuddyStatusRoute(ctx, deps) {
	const path = deps.path ?? "/plugins/dsh-workbuddy-bridge/status";
	ctx.effect(() => {
		const dispose = ctx.webServer.register({
			kind: "exact",
			path,
			handler: workBuddyStatusHandler(deps)
		});
		return () => {
			dispose();
		};
	}, "dsh-workbuddy-bridge: Web status route");
}
//#endregion
//#region src/web/credit.ts
/**
* The request must be addressed to the loopback interface, and a
* browser-attached Origin must be loopback too. Identical to the status route's
* guard: the Host check drops DNS-rebinding pages, and the card's same-origin
* fetches carry no Origin and pass on Host alone.
*/
function loopbackRequest$1(req) {
	return hostIsLoopback(req.headers.host) && originIsLoopback(req.headers.origin);
}
function json$3(res, status, body) {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"Content-Type": "application/json",
		"Cache-Control": "no-store",
		"Content-Length": Buffer.byteLength(payload)
	});
	res.end(payload);
}
/**
* One Session's accounting.
*
* A missing `sessionId` is answered with an empty document rather than an
* error: the browser half asks on behalf of whatever Session it is rendering,
* and "this Session has no recorded costs" is a normal, silent state — the row
* simply shows no label.
*
* @param deps - the accounting index.
* @param sessionId - the Session to answer for.
* @returns the document the browser half renders from.
*/
function workBuddySessionCredits(deps, sessionId) {
	return {
		sessionId,
		credits: deps.credits.forSession(sessionId)
	};
}
/** The credit route's request handler, extracted so tests can mount it bare. */
function workBuddyCreditHandler(deps) {
	return async (req, res) => {
		if (req.method !== "GET") {
			json$3(res, 405, { error: "method not allowed" });
			return;
		}
		if (!loopbackRequest$1(req)) {
			json$3(res, 403, { error: "request-not-trusted" });
			return;
		}
		json$3(res, 200, workBuddySessionCredits(deps, new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("sessionId") ?? ""));
	};
}
/** Mount the GET credit route on an optional webServer context. */
function registerWorkBuddyCreditRoute(ctx, deps) {
	const path = deps.path ?? "/plugins/dsh-workbuddy-bridge/credit";
	ctx.effect(() => {
		const dispose = ctx.webServer.register({
			kind: "exact",
			path,
			handler: workBuddyCreditHandler(deps)
		});
		return () => {
			dispose();
		};
	}, "dsh-workbuddy-bridge: Web credit route");
}
//#endregion
//#region src/web/checkin.ts
function json$2(res, status, body) {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"cache-control": "no-store"
	});
	res.end(payload);
}
/** Redact an error to something a card may show. */
function safeMessage$1(error) {
	return error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300);
}
/**
* Build the route handler.
* @param deps - the scheduler and the path override.
* @returns a Node request handler.
*/
function workBuddyCheckinHandler(deps) {
	return async (req, res) => {
		if (!hostIsLoopback(req.headers.host) || !originIsLoopback(req.headers.origin)) {
			json$2(res, 403, { error: "forbidden" });
			return;
		}
		if (req.method !== "GET") {
			json$2(res, 405, { error: "method not allowed" });
			return;
		}
		let force = false;
		try {
			const value = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("force");
			force = value === "1" || value === "true";
		} catch {
			force = false;
		}
		try {
			json$2(res, 200, force ? await deps.checkin.run({ force: true }) : deps.checkin.snapshot());
		} catch (error) {
			json$2(res, 500, { error: safeMessage$1(error) });
		}
	};
}
/**
* Mount the check-in route on an optional webServer context.
* @param ctx - the webServer-bearing context.
* @param deps - the scheduler and the path override.
*/
function registerWorkBuddyCheckinRoute(ctx, deps) {
	const path = deps.path ?? "/plugins/dsh-workbuddy-bridge/checkin";
	ctx.effect(() => {
		const dispose = ctx.webServer.register({
			kind: "exact",
			path,
			handler: workBuddyCheckinHandler(deps)
		});
		return () => {
			dispose();
		};
	}, "dsh-workbuddy-bridge: Web check-in route");
}
//#endregion
//#region src/web/probe-route.ts
/**
* Probe control route: the only state-changing endpoint the plugin exposes.
*
* Two guards, because they stop different things (each is pinned by its own
* spec — `tests/loopback.spec.ts` for the first, `tests/probe-route.spec.ts`
* for both together):
*
* 1. **Loopback Host + Origin**, shared with the status route. This drops
*    DNS-rebinding pages, whose requests arrive addressed to the attacker's
*    domain.
* 2. **An in-process random key**, minted per process and handed only to the
*    same-origin card. Loopback alone is *not* authentication — any local
*    process can write `Host: 127.0.0.1` — so a route that spends the user's
*    credit must prove the caller was told the key.
*
* A probe request is never accepted with a prompt, a model id outside the
* live catalog, or a sentinel from the browser: it is assembled entirely
* host-side. (Scope: the `probe` action only — `set-model-visibility`
* deliberately accepts a model id the current catalog no longer lists, since
* a hidden id is kept for when the model returns.)
*
* @module dsh-workbuddy-bridge/probe-route
*/
/** Largest control body accepted; these payloads are a few dozen bytes. */
const MAX_BODY_BYTES = 4096;
/** Mint the per-process control key. */
function createProbeKey() {
	return randomBytes(24).toString("hex");
}
/**
* Constant-time key comparison; a length mismatch is a failure, not a crash.
*/
function keyMatches(expected, presented) {
	if (presented === void 0 || presented.length !== expected.length) return false;
	const a = Buffer.from(expected);
	const b = Buffer.from(presented);
	return a.length === b.length && timingSafeEqual(a, b);
}
function json$1(res, status, body) {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"Content-Type": "application/json",
		"Content-Length": Buffer.byteLength(payload)
	});
	res.end(payload);
}
/** Read the request body with a hard ceiling. */
async function readBody(req) {
	const chunks = [];
	let total = 0;
	for await (const chunk of req) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buffer.length;
		if (total > MAX_BODY_BYTES) return void 0;
		chunks.push(buffer);
	}
	return Buffer.concat(chunks).toString("utf8");
}
/** Parse and shape-check an action; unknown fields are ignored, not trusted. */
function parseAction(text) {
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
	const wrapped = parsed;
	const action = wrapped["action"];
	if (action === "clear") return { action: "clear" };
	if (action === "refresh") return { action: "refresh" };
	if (action === "set-model-visibility") {
		const model = wrapped["model"];
		const account = wrapped["account"];
		if (typeof model !== "string" || model.trim() === "") return void 0;
		if (typeof wrapped["visible"] !== "boolean") return void 0;
		if (typeof account !== "string" || account === "") return void 0;
		return {
			action: "set-model-visibility",
			model: model.trim(),
			visible: wrapped["visible"],
			account
		};
	}
	if (action === "probe") {
		const model = wrapped["model"];
		if (typeof model !== "string" || model.trim() === "") return void 0;
		return {
			action: "probe",
			model: model.trim()
		};
	}
}
/**
* The control route's handler, extracted so tests can mount it on a bare
* server with a known key.
*/
function workBuddyProbeHandler(deps, key) {
	return async (req, res) => {
		if (req.method !== "POST") {
			json$1(res, 405, { error: "method not allowed" });
			return;
		}
		if (!hostIsLoopback(req.headers.host) || !originIsLoopback(req.headers.origin)) {
			json$1(res, 403, { error: "request-not-trusted" });
			return;
		}
		if (!keyMatches(key, req.headers["x-workbuddy-probe-key"])) {
			json$1(res, 403, { error: "invalid-probe-key" });
			return;
		}
		const body = await readBody(req);
		if (body === void 0) {
			json$1(res, 413, { error: "body too large" });
			return;
		}
		const action = parseAction(body);
		if (action === void 0) {
			json$1(res, 400, { error: "invalid action" });
			return;
		}
		try {
			if (action.action === "clear") {
				deps.clear();
				json$1(res, 200, { state: "cleared" });
				return;
			}
			if (action.action === "refresh") {
				if (deps.refresh === void 0) {
					json$1(res, 404, { error: "refresh-not-supported" });
					return;
				}
				json$1(res, 200, await deps.refresh());
				return;
			}
			if (action.action === "set-model-visibility") {
				if (deps.setModelVisibility === void 0) {
					json$1(res, 404, { error: "visibility-setting-not-supported" });
					return;
				}
				json$1(res, 200, await deps.setModelVisibility(action.model, action.visible === true, action.account));
				return;
			}
			json$1(res, 200, await deps.probe(action.model));
		} catch (error) {
			json$1(res, 500, { error: error instanceof Error ? error.message : String(error) });
		}
	};
}
/** Mount the POST probe-control route on an optional webServer context. */
function registerWorkBuddyProbeRoute(ctx, deps, key) {
	const path = deps.path ?? "/plugins/dsh-workbuddy-bridge/probe";
	ctx.effect(() => {
		const dispose = ctx.webServer.register({
			kind: "exact",
			path,
			handler: workBuddyProbeHandler(deps, key)
		});
		return () => {
			dispose();
		};
	}, "dsh-workbuddy-bridge: probe control route");
}
//#endregion
//#region src/web/accounts.ts
/** Redact token-like content before it crosses to the browser. */
function safeMessage(error) {
	return (error instanceof Error ? error.message : String(error)).replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/gu, "[redacted token]").replace(/(\b(?:code|token|refresh_token|access_token)=)[^&\s]+/giu, "$1[redacted]").slice(0, 500);
}
function json(res, status, body) {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"Content-Type": "application/json",
		"Content-Length": Buffer.byteLength(payload)
	});
	res.end(payload);
}
/**
* The request must be addressed to the loopback interface, and a
* browser-attached Origin must be loopback too.
*/
function loopbackRequest(req) {
	return hostIsLoopback(req.headers.host) && originIsLoopback(req.headers.origin);
}
/** Assemble the accounts document. */
async function workBuddyWebAccounts(deps) {
	return {
		accounts: await deps.accounts(),
		directory: deps.directory()
	};
}
/** Build the route handler. */
function workBuddyAccountsHandler(deps) {
	return async (req, res) => {
		if (req.method !== "GET") {
			json(res, 405, { error: "method not allowed" });
			return;
		}
		if (!loopbackRequest(req)) {
			json(res, 403, { error: "request-not-trusted" });
			return;
		}
		try {
			json(res, 200, await workBuddyWebAccounts(deps));
		} catch (error) {
			json(res, 500, { error: safeMessage(error) });
		}
	};
}
/** Mount the GET accounts route on an optional webServer context. */
function registerWorkBuddyAccountsRoute(ctx, deps) {
	const path = deps.path === "" ? WORKBUDDY_ACCOUNTS_PATH : deps.path;
	ctx.effect(() => {
		const dispose = ctx.webServer.register({
			kind: "exact",
			path,
			handler: workBuddyAccountsHandler(deps)
		});
		return () => {
			dispose();
		};
	}, "dsh-workbuddy-bridge: Web accounts route");
}
//#endregion
//#region src/accounts.ts
/**
* Multi-account support: one plugin-owned credential document per signed-in
* WorkBuddy account, each registered as its own DSH provider.
*
* **Why this exists.** The desktop app keeps exactly one signed-in account per
* product: `workbuddy-desktop.info` is rewritten on every account switch, so a
* single variant can only ever serve whoever is signed in *now*. A user with
* two WorkBuddy subscriptions therefore cannot reach both accounts from one
* DSH install — switching in the desktop app simply moves the one provider to
* the other account.
*
* The fix is a directory of per-account credential documents
* (`$DSH_HOME/workbuddy-accounts/<variant>--<uid>.json`, the same on-disk shape
* as the plugin's own copy so it round-trips through the same reader) plus one
* provider registration per document. A document is written the first time an
* account is *seen* — either as the desktop sign-in or as a successful refresh
* — so the set of accounts grows without any extra step beyond signing each
* one in once.
*
* **Each slot reads only its own file.** A slot store is given a nonexistent
* `desktopPath`, which makes the desktop branch of `current()` resolve to
* nothing: the authority for a slot is its own document, never "whoever the
* desktop app has signed in now". Without that, one slot would adopt the
* currently-signed-in account's identity on the next refresh and two providers
* would silently serve the same account.
*
* @module dsh-workbuddy-bridge/accounts
*/
/** Directory under `$DSH_HOME` holding one document per account. */
const ACCOUNTS_DIRECTORY = "workbuddy-accounts";
/** On-disk format of a slot document; matches the plugin-owned copy. */
const SLOT_FORMAT_VERSION = 1;
/** A sentinel that is never created, used to silence a slot's desktop branch. */
const WORKBUDDY_SLOT_DESKTOP_SENTINEL = ".no-desktop-sign-in";
/** Absolute path of the multi-account directory. */
function workbuddyAccountsDirectory() {
	return join(resolveDshHome(), ACCOUNTS_DIRECTORY);
}
/** Absolute path of one account's document. */
function workbuddyAccountPath(variant, uid) {
	return join(workbuddyAccountsDirectory(), `${variant.id}--${uid}.json`);
}
/**
* Absolute path a slot store passes as its `desktopPath` to disable the
* desktop branch: the file is never created, so `readDesktop()` reports
* `undefined` and the slot's own document is the only authority.
*/
function workbuddySlotDesktopPath() {
	return join(workbuddyAccountsDirectory(), WORKBUDDY_SLOT_DESKTOP_SENTINEL);
}
/**
* A filesystem- and route-safe tag derived from a uid.
*
* Uids are UUIDs, which are safe but long; an 8-character prefix is unique in
* practice and keeps provider ids, route paths, and filenames readable. The
* caller resolves the (vanishingly unlikely) collision by appending an index.
*/
function slugOf(uid) {
	const compact = uid.replace(/[^0-9a-z]/giu, "").toLowerCase();
	return compact.slice(0, 8) === "" ? "account" : compact.slice(0, 8);
}
/** Read a slot document into a slot descriptor, or `undefined` when unusable. */
function slotFromDocument(variant, path, document) {
	if (typeof document !== "object" || document === null || Array.isArray(document)) return void 0;
	const record = document;
	if (record["version"] !== SLOT_FORMAT_VERSION) return void 0;
	const stored = record["credential"];
	if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return void 0;
	const credential = stored;
	const uid = typeof credential["uid"] === "string" ? credential["uid"].trim() : "";
	if (uid === "") return void 0;
	const uin = typeof credential["uin"] === "string" ? credential["uin"].trim() : "";
	const nickname = typeof credential["nickname"] === "string" ? credential["nickname"].trim() : "";
	const label = nickname !== "" ? nickname : uin !== "" ? uin : uid.slice(0, 8);
	return {
		id: "",
		slug: slugOf(uid),
		uid,
		uin,
		nickname,
		path,
		displayName: `${variant.displayName} · ${label}`
	};
}
/**
* Every usable account slot for one variant, ordered by their human label.
*
* Read synchronously on purpose: this runs once per plugin start, before any
* provider is registered, and the caller needs the complete set to build its
* runtimes. A malformed or foreign document is skipped rather than thrown —
* one corrupt file must not cost the user their other accounts.
*/
function readWorkBuddyAccountSlots(variant) {
	const directory = workbuddyAccountsDirectory();
	let names;
	try {
		names = readdirSync(directory);
	} catch {
		return [];
	}
	const prefix = `${variant.id}--`;
	const slots = [];
	const used = /* @__PURE__ */ new Set();
	for (const name of [...names].sort()) {
		if (!name.startsWith(prefix) || !name.endsWith(".json") || name.endsWith(".lock")) continue;
		const path = join(directory, name);
		let document;
		try {
			document = JSON.parse(readFileSync(path, "utf8"));
		} catch {
			continue;
		}
		const slot = slotFromDocument(variant, path, document);
		if (slot === void 0) continue;
		let slug = slot.slug;
		for (let index = 2; used.has(slug); index += 1) slug = `${slot.slug}-${index}`;
		used.add(slug);
		slots.push({
			...slot,
			slug,
			id: `${variant.id}--${slug}`
		});
	}
	return slots.sort((left, right) => left.displayName.localeCompare(right.displayName) || left.uid.localeCompare(right.uid));
}
/**
* The variant descriptor a slot registers under.
*
* Every field that must not be shared with the base variant — the provider id,
* the three `$DSH_HOME` state files, and the three same-origin routes — gets a
* per-slot suffix. The rest (region, app names, desktop filename) is inherited:
* a slot is the same product, just a different account.
*/
function workbuddySlotVariant(base, slot) {
	const tag = slot.slug;
	return {
		...base,
		id: slot.id,
		displayName: slot.displayName,
		ownFilename: `${base.id}--${slot.uid}.json`,
		probeFilename: base.probeFilename.replace(/\.json$/u, `--${tag}.json`),
		catalogFilename: base.catalogFilename.replace(/\.json$/u, `--${tag}.json`),
		visibilityFilename: base.visibilityFilename.replace(/\.json$/u, `--${tag}.json`),
		statusPath: `${base.statusPath}/${tag}`,
		probePath: `${base.probePath}/${tag}`,
		checkinPath: `${base.checkinPath}/${tag}`
	};
}
/**
* Persist one account's credential so it keeps its own provider next start.
*
* Best effort by design: a failure here costs the user a convenience, never a
* working sign-in, so the error is swallowed rather than failing the request
* that happened to trigger the write. Only documents carrying a uid qualify —
* a uid-less credential cannot be named, addressed, or told apart, so it has no
* slot to occupy.
*
* @param variant - the base (unsuffixed) variant the account belongs to.
* @param credential - the normalized credential just read or refreshed.
* @returns the document path that now holds the account, when it was written.
*/
async function rememberWorkBuddyAccount(variant, credential) {
	if (credential.uid === "") return void 0;
	const path = workbuddyAccountPath(variant, credential.uid);
	if (existsSync(path)) return path;
	try {
		await mkdir(workbuddyAccountsDirectory(), {
			recursive: true,
			mode: 448
		});
		await withFileLock(path, async () => {
			await writeFileAtomic(path, `${JSON.stringify({
				version: SLOT_FORMAT_VERSION,
				credential
			}, null, 2)}\n`, {
				mode: 384,
				dirMode: 448
			});
		});
		return path;
	} catch {
		return;
	}
}
/**
* Create the multi-account directory up front, so a user can drop documents
* into it without first guessing the path.
*
* Synchronous and silent: `mkdir --recursive` on an existing directory is a
* no-op, and a read-only home is not a reason to fail plugin start.
*/
function ensureWorkBuddyAccountsDirectory() {
	try {
		mkdirSync(workbuddyAccountsDirectory(), {
			recursive: true,
			mode: 448
		});
	} catch {}
}
//#endregion
//#region src/index.ts
/** Stable Cordis plugin name. */
const name = "llm-workbuddy";
/** The model registry required before the provider can register. */
const inject = ["llm"];
/**
* How often the credential files are re-checked, in milliseconds.
*
* A startup-only catalog fetch cannot notice a sign-in that happens while DSH
* is already running, so the model group would not appear until a restart. This
* poll is a cheap existence/parse read of at most a few local files: it never
* contacts the network and never runs a reasoning probe.
*
* `DSH_WORKBUDDY_POLL_MS` overrides it. That exists so the sweep can be
* exercised end to end in tests and shortened while diagnosing a slow sign-in
* on a real machine; it is not a product setting and no UI exposes it. The
* value is clamped to a sane range so a mistaken override cannot turn the poll
* into a busy loop.
*/
const CREDENTIAL_POLL_MS = 3e4;
/** Floor and ceiling for the overridable poll interval. */
const MIN_POLL_MS = 100;
const MAX_POLL_MS = 864e5;
/** Resolve the sweep interval, honoring the override when it is usable. */
function credentialPollMs() {
	const override = Number(process.env["DSH_WORKBUDDY_POLL_MS"]);
	if (!Number.isFinite(override) || override < MIN_POLL_MS) return CREDENTIAL_POLL_MS;
	return Math.min(override, MAX_POLL_MS);
}
/**
* How long to wait before retrying a catalog fetch that failed.
*
* The credential sweep deliberately does not re-fetch a catalog it already has
* (a same-identity token rotation carries no new model information). But a
* *failed* fetch must not be treated the same way: without a retry, one
* transient network blip at startup would leave the group on the built-in
* fallback roster until the user noticed and pressed refresh. This bound keeps
* that recovery automatic while still honoring the "not every round" rule — at
* most one attempt per interval, and none at all once a live catalog lands.
*
* Expressed as a multiple of the sweep rather than a fixed duration so the two
* stay in proportion under the `DSH_WORKBUDDY_POLL_MS` override.
*/
const CATALOG_RETRY_SWEEPS = 10;
/** Explicit CN desktop auth-file path (shared by the plugin schema and its section). */
const AUTH_FILE_FIELD = z.string().default("").volatile().description("WorkBuddy desktop auth file (defaults to the app's own location)");
/** Explicit international desktop auth-file path (shared by the plugin schema and its section). */
const AUTH_FILE_AI_FIELD = z.string().default("").volatile().description("WorkBuddy AI desktop auth file (defaults to the app's own location)");
/** Probe authorization (shared by the plugin schema and the CN section). */
const PROBE_CONSENT_FIELD = z.boolean().default(false).volatile().description("Authorize reasoning-effort probes (each probe sends real requests that may consume credit)");
const MAXIMUM_CONTEXT_WINDOW_FIELD = z.boolean().default(true).volatile().description("Use the largest context window declared by WorkBuddy AI when alternatives are available (on by default)");
/**
* Unattended daily check-in.
*
* On by default: the campaign grants credit for claiming a day, so a user who
* installed this plugin to avoid opening the desktop app should not have to
* open it once a day anyway. Turning it off leaves the manual route in place.
*/
const AUTO_CHECKIN_FIELD = z.boolean().default(true).volatile().description("Claim the daily WorkBuddy check-in credit automatically (on by default)");
/**
* Serve every account the plugin has seen, not just the one signed in today.
*
* On by default: an unused feature costs nothing (a single directory read at
* start), while a user who has signed two accounts in has no way to discover
* the feature existed if it started off. Turning it off leaves only the
* currently signed-in account per product.
*/
const DISCOVER_ACCOUNTS_FIELD = z.boolean().default(true).volatile().description("Serve every WorkBuddy account this plugin has seen, one model group each (on by default)");
const Config = z.object({
	authFile: AUTH_FILE_FIELD,
	authFileAI: AUTH_FILE_AI_FIELD,
	probeConsent: PROBE_CONSENT_FIELD,
	useMaximumContextWindow: MAXIMUM_CONTEXT_WINDOW_FIELD,
	autoCheckin: AUTO_CHECKIN_FIELD,
	discoverAccounts: DISCOVER_ACCOUNTS_FIELD
});
/**
* Read the current plain configuration.
*
* Called at the point of use rather than cached: see {@link ConfigRefs}. Several
* callers are lazy accessors evaluated long after `apply` returned, and those
* must observe an edit made in between.
* @param refs - the reference face handed to `apply`.
* @returns the values in effect right now.
*/
function configOf(refs) {
	return {
		authFile: refs.authFile.get() ?? "",
		authFileAI: refs.authFileAI.get() ?? "",
		probeConsent: refs.probeConsent?.get() ?? false,
		useMaximumContextWindow: refs.useMaximumContextWindow?.get() ?? true,
		autoCheckin: refs.autoCheckin?.get() ?? true,
		discoverAccounts: refs.discoverAccounts?.get() ?? true
	};
}
/** Stable identity key used by credentials, probe records, and catalog entries. */
function credentialIdentity(credential) {
	return `${credential.uid}:${credential.enterpriseId ?? ""}`;
}
/**
* The account key model-visibility preferences are stored under: the stable
* identity, but only when it carries a uid.
*
* A credential whose desktop document carried no `account.uid` normalizes to
* an empty string; keying preferences on the resulting `":enterpriseId"` would
* silently share one bucket between every such account. Those accounts get no
* per-account preferences at all — everything stays visible and the control
* route explains the refusal — which is the only honest degradation: it never
* applies one account's hidden list to another.
*/
function visibilityAccountOf(credential) {
	return credential.uid === "" ? void 0 : credentialIdentity(credential);
}
/**
* Read the configured explicit auth-file path for one variant.
*
* An empty string means "not set" — that is what the schema's default and the
* form's empty field both produce — and it must be reported as `undefined`
* rather than passed along. The consumers below treat a *present* path as
* authoritative and stop falling back to the env var and the platform default,
* so forwarding `''` would silently disable both.
* @param config - the plain configuration in effect.
* @param variant - which of the two desktop apps this is for.
* @returns the configured path, or `undefined` when the field is empty.
*/
function configuredAuthFile(config, variant) {
	const path = variant.region === "cn" ? config.authFile : config.authFileAI;
	return path === "" ? void 0 : path;
}
/**
* The static catalog a variant serves before its first successful fetch.
*
* Each variant has its own roster: the two endpoints share several model ids
* but not their billing, context windows, or reasoning sets, so one shared
* fallback would misdescribe whichever variant it was not captured from.
*/
function fallbackFor(variant) {
	return variant.region === "cn" ? FALLBACK_WORKBUDDY_MODELS : FALLBACK_WORKBUDDY_AI_MODELS;
}
/**
* The unsuffixed product variant a runtime belongs to.
*
* Primary runtimes are one of {@link WORKBUDDY_VARIANTS} by identity; slots are
* `workbuddy--<slug>` and `workbuddy-ai--<slug>`. Both answer here so callers
* never compare provider ids to decide what product they are looking at.
*/
function baseVariantOf(variant) {
	return WORKBUDDY_VARIANTS.find((candidate) => candidate.id === variant.id) ?? WORKBUDDY_VARIANTS.find((candidate) => variant.id.startsWith(`${candidate.id}--`)) ?? variant;
}
/** Build one variant's stores and probe state. */
function createVariantRuntime(config, variant, identityOf, accountOf, creditIndex, slot) {
	const client = new WorkBuddyUpstreamClient({
		onChatRequest: ({ url, headers, body }) => {
			rememberChatRequest(url, headers, body);
		},
		onChatOutcome: (outcome) => {
			recordChatOutcome(outcome.status, outcome.message);
		}
	});
	const configured = configuredAuthFile(config, variant);
	const store = new WorkBuddyCredentialStore({
		variant,
		...slot === void 0 ? configured === void 0 ? {} : { desktopPath: configured } : {
			desktopPath: workbuddySlotDesktopPath(),
			ownPath: slot.path
		},
		refresh: (credential) => client.refreshToken(credential)
	});
	const fallback = fallbackFor(variant);
	const catalog = new WorkBuddyCatalog(fallback);
	if (variant.region !== "cn") catalog.setUseMaximumContextWindow(config.useMaximumContextWindow === true);
	catalog.setVisible(false);
	const probeStore = new WorkBuddyProbeStore({
		pluginVersion: WORKBUDDY_BRIDGE_VERSION,
		path: workbuddyProbePath(variant.probeFilename)
	});
	const savedCatalogs = new WorkBuddyCatalogStore(workbuddyCatalogPath(variant.catalogFilename));
	const visibilityStore = new WorkBuddyVisibilityStore(workbuddyVisibilityPath(variant.visibilityFilename));
	const probeService = new WorkBuddyProbeService({
		store: probeStore,
		catalog,
		credentials: store,
		client,
		consent: () => config.probeConsent,
		account: () => identityOf(variant.id)
	});
	return {
		variant,
		store,
		client,
		...slot === void 0 ? {} : { slot },
		baseVariant: baseVariantOf(variant),
		catalog,
		probeStore,
		probeService,
		checkin: new WorkBuddyCheckinService({
			variant,
			store,
			client,
			enabled: () => config.autoCheckin !== false
		}),
		creditLog: new WorkBuddyCreditLog(),
		creditIndex,
		savedCatalogs,
		visibilityStore,
		account: () => accountOf(variant.id),
		fallback,
		catalogSource: "fallback",
		catalogFetchedAtMs: void 0,
		catalogError: void 0,
		lastFetchAtMs: 0,
		catalogGeneration: 0,
		inflightFetch: void 0,
		invalidate: () => {},
		registered: false,
		release: void 0
	};
}
/** The catalog provenance the card displays. */
function catalogSection(runtime) {
	const fetch = runtime.client.lastCatalog;
	return {
		source: runtime.catalogSource,
		...runtime.catalogFetchedAtMs === void 0 ? {} : { fetchedAt: runtime.catalogFetchedAtMs },
		...fetch?.appVersion === void 0 ? {} : { appVersion: fetch.appVersion.version },
		...runtime.catalogError === void 0 ? {} : { error: runtime.catalogError }
	};
}
/**
* One row per reasoning model, describing its thinking-level switch.
*
* The judgement comes from {@link resolveEfforts} — the *same* function the
* adapter builds the model picker from — so the composer's bulb and the picker
* cannot describe different models. That sharing is the fix for what used to be
* two independent answers: a candidate list ("who could be probed") beside a
* result list ("who has been probed"), which between them told the user nothing
* about the only question they had, namely which models let them pick a level.
*
* Read through `recordFor` rather than straight from the store, so a record the
* adapter already discounts — its catalog row changed, it aged past the TTL, or
* the upstream has since declared a set — is discounted here too. A model the
* upstream dropped leaves the catalog entirely and drops out of this list.
*/
function probeSection(runtime, consent) {
	const models = runtime.catalog.current().flatMap((info) => {
		if (info.reasoning?.supports !== true) return [];
		const record = runtime.probeService.recordFor(info.id);
		const resolved = resolveEfforts(info, record);
		return [{
			id: info.id,
			name: info.name,
			efforts: resolved.efforts,
			source: resolved.source,
			detectable: resolved.detectable,
			...record === void 0 ? {} : {
				validation: record.validation,
				probedAt: record.probedAtMs
			}
		}];
	});
	return {
		consent,
		running: runtime.probeService.isRunning(),
		models: detectedFirst(models)
	};
}
/**
* Order the effort rows for display: most recently detected first, then the
* catalog's own order.
*
* The list is no longer "the models you could probe" but "every model and what
* its switch does", so it must stay stable as detections land — a row that
* moves when its own result arrives is a row the user has to find again. Only
* the detected rows are promoted, and ties keep catalog order (a stable sort),
* which is what makes the movement predictable.
*/
function detectedFirst(rows) {
	return [...rows].sort((a, b) => (b.probedAt ?? -1) - (a.probedAt ?? -1));
}
/**
* Start one variant: its loopback endpoint, provider registration, and
* configuration-card wiring.
*
* Registration waits for the shim to hold a port, because the provider's
* models read the shim origin at construction time. A failure here is
* contained to this variant: the caller logs it and the other keeps working.
*
* @returns whether the provider registered.
*/
async function startVariant(ctx, runtime) {
	if (runtime.duplicateAccount === true) return false;
	const { variant, store, client, catalog, probeService, creditLog } = runtime;
	const shim = createWorkBuddyShim({
		store,
		client,
		catalog,
		logger: ctx.logger,
		observeCredit: (responseId, credit) => {
			creditLog.record(responseId, credit);
		}
	});
	try {
		await shim.ready;
	} catch (error) {
		ctx.logger.error(`dsh-workbuddy-bridge: ${variant.displayName} loopback endpoint failed to start`, error);
		return false;
	}
	try {
		const workbuddy = createWorkBuddyAdapter({
			providerId: variant.id,
			displayName: variant.displayName,
			shim,
			store,
			catalog,
			resolveAttachments: () => ctx.get("attachments"),
			observe: (modelId) => probeService.recordFor(modelId),
			hidden: () => {
				const account = runtime.account();
				return account === void 0 ? [] : runtime.visibilityStore.hidden(account);
			}
		});
		runtime.invalidate = () => {
			workbuddy.invalidate();
			ctx.emit("llm/adapters-updated");
		};
		const releaseAdapter = ctx.llm.registerAdapter([variant.id], workbuddy.adapter);
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			runtime.release = void 0;
			runtime.registered = false;
			releaseAdapter();
			shim.close();
		};
		runtime.release = release;
		runtime.registered = true;
		try {
			ctx.effect(() => release);
		} catch {
			release();
		}
		return runtime.registered;
	} catch (error) {
		ctx.logger.error(`dsh-workbuddy-bridge: ${variant.displayName} provider registration failed`, error);
		shim.close();
		return false;
	}
}
/**
* Start both variants: their loopback endpoints, the `workbuddy` and
* `workbuddy-ai` providers, their configuration cards, and their
* credential-driven catalog lifecycles.
*
* Each variant registers unconditionally; what varies is whether its catalog is
* *visible*. An empty catalog is how DSH hides a model group (the host filters
* out groups with no models), which keeps a sign-in that happens after startup
* working without re-registering the provider.
*/
function apply(ctx, refs) {
	/**
	* The configuration in effect *now*.
	*
	* A function rather than a captured object because the references are live:
	* the lazy accessors registered below outlive `apply`, and an edit made in
	* between must be visible to them.
	*/
	const config = () => configOf(refs);
	/** Timers and in-flight work belonging to this plugin instance. */
	let stopped = false;
	const timers = [];
	/**
	* The account identity each variant last published a catalog for. Keeps a
	* same-identity token rotation from re-fetching, and lets a late response
	* from a previous identity be discarded instead of overwriting a newer one.
	*/
	const lastIdentities = /* @__PURE__ */ new Map();
	/**
	* The visibility account key each variant last adopted, parallel to
	* {@link lastIdentities}: same credential, second key — undefined both when
	* signed out and when the credential carried no uid, which is exactly the
	* case that must not fall back to a shared preference bucket.
	*/
	const lastAccounts = /* @__PURE__ */ new Map();
	const creditIndex = new WorkBuddySessionCreditIndex();
	const identityOf = (id) => lastIdentities.get(id);
	const accountOf = (id) => lastAccounts.get(id);
	/**
	* Every runtime to bring up: one primary per product, plus one per stored
	* account slot.
	*
	* Read here for the first bring-up; afterwards {@link reconcileSlots} keeps
	* the list current, so an account that signs in (or whose document is
	* removed) while the plugin runs gains or loses its group without a restart.
	* The array identity is therefore stable and only ever mutated in place.
	*/
	const buildRuntimes = () => {
		const initial = config();
		const built = [];
		for (const base of WORKBUDDY_VARIANTS) {
			built.push(createVariantRuntime(initial, base, identityOf, accountOf, creditIndex));
			if (initial.discoverAccounts !== true) continue;
			for (const slot of readWorkBuddyAccountSlots(base)) built.push(createVariantRuntime(initial, workbuddySlotVariant(base, slot), identityOf, accountOf, creditIndex, slot));
		}
		return built;
	};
	ensureWorkBuddyAccountsDirectory();
	const runtimes = buildRuntimes();
	/** Guards {@link reconcileSlots} against an overlapping sweep. */
	let reconciling = false;
	const probeKey = createProbeKey();
	/**
	* Point a variant at an account identity, invalidating whatever the previous
	* one left behind.
	*
	* One helper for all four transitions (sweep sign-in, sweep sign-out, manual
	* refresh, manual refresh sign-out) because each of them used to do its own
	* partial version, and the manual path forgot pieces the sweep did. Every
	* transition bumps {@link VariantRuntime.catalogGeneration}, which is what
	* makes an in-flight request from before the change refuse to write back.
	*
	* Probe observations are kept across an account change: the store nests them
	* per account, so the departing account's records simply stop being served
	* (every read is account-scoped) and are found intact if that account
	* returns. The "signed out, then in as someone else" sequence that used to
	* look like a first sighting is still safe — a record only ever answers for
	* the account stamped on it, so the new account inherits nothing. Visibility
	* preferences are kept for the same reason, and read through the new
	* account's key immediately: the picker re-lists after the invalidate below
	* and a returning account finds its own hidden list back in force.
	*
	* @param identity - the account now in effect, or `undefined` when signed out.
	* @param account - the visibility key for that same credential (`undefined`
	* also when the credential carries no uid); stored alongside the identity so
	* preference reads never guess it from the identity string.
	*/
	const adoptIdentity = (runtime, identity, account) => {
		const id = runtime.variant.id;
		const known = lastIdentities.get(id);
		if (known === identity) return;
		const hadCredential = known !== void 0;
		if (identity === void 0) lastIdentities.delete(id);
		else lastIdentities.set(id, identity);
		if (account === void 0) lastAccounts.delete(id);
		else lastAccounts.set(id, account);
		runtime.catalogGeneration += 1;
		runtime.inflightFetch?.controller.abort();
		runtime.inflightFetch = void 0;
		if (hadCredential && known !== identity) runtime.invalidate();
		if (identity === void 0) {
			if (known !== void 0) runtime.savedCatalogs.delete(known);
			runtime.catalog.set(runtime.fallback);
			runtime.catalogSource = "fallback";
			runtime.catalogFetchedAtMs = void 0;
			runtime.catalogError = void 0;
			if (runtime.catalog.setVisible(false)) runtime.invalidate();
			return;
		}
		const saved = runtime.savedCatalogs.get(identity);
		if (saved !== void 0) {
			runtime.catalog.set([...saved.models]);
			runtime.catalogSource = "saved";
			runtime.catalogFetchedAtMs = saved.fetchedAtMs;
		} else {
			runtime.catalog.set(runtime.fallback);
			runtime.catalogSource = "fallback";
			runtime.catalogFetchedAtMs = void 0;
		}
		runtime.catalogError = void 0;
		runtime.catalog.setVisible(true);
		runtime.invalidate();
	};
	/**
	* Mounts one runtime's same-origin routes, once the web server is available.
	*
	* Assigned inside the `webServer` injection below and called again from
	* {@link reconcileSlots} for every account slot discovered while the plugin
	* runs: a route set is per runtime, so a slot that appears later needs its own
	* card endpoints or its group has no working configuration card.
	*/
	let mountRuntimeRoutes;
	ctx.inject(["webServer"], (webCtx) => {
		registerWorkBuddyCreditRoute(webCtx, { credits: creditIndex });
		registerWorkBuddyAccountsRoute(webCtx, {
			path: WORKBUDDY_ACCOUNTS_PATH,
			directory: () => workbuddyAccountsDirectory(),
			accounts: async () => {
				const rows = [];
				for (const runtime of runtimes) {
					if (runtime.duplicateAccount === true) continue;
					const credential = await runtime.store.current().catch(() => void 0);
					rows.push({
						id: runtime.variant.id,
						displayName: runtime.variant.displayName,
						...credential?.uin === void 0 ? {} : { uin: credential.uin },
						...credential?.nickname === void 0 ? {} : { nickname: credential.nickname },
						primary: runtime.slot === void 0,
						signedIn: credential !== void 0,
						statusPath: runtime.variant.statusPath,
						checkinPath: runtime.variant.checkinPath
					});
				}
				return rows;
			}
		});
		mountRuntimeRoutes = (runtime) => {
			registerWorkBuddyStatusRoute(webCtx, {
				path: runtime.variant.statusPath,
				store: runtime.store,
				client: runtime.client,
				models: () => runtime.catalog.current(),
				catalog: () => catalogSection(runtime),
				probe: () => probeSection(runtime, config().probeConsent),
				probeKey,
				replayCaptured: async () => {
					const captured = lastCapturedRequest();
					if (captured === void 0) return { error: "nothing captured" };
					const credential = await runtime.store.resolve();
					const result = await runtime.client.chatStream(credential, captured.body);
					return {
						ok: result.ok,
						replayedStatus: result.ok ? result.response.status : result.status,
						capturedAt: captured.at,
						capturedStatus: captured.status,
						bodyLength: captured.body.length
					};
				},
				visibility: () => {
					const account = runtime.account();
					return account === void 0 ? void 0 : {
						account,
						hidden: runtime.visibilityStore.hidden(account)
					};
				},
				...runtime.baseVariant.region === "cn" ? {} : { useMaximumContextWindow: () => config().useMaximumContextWindow }
			});
			registerWorkBuddyProbeRoute(webCtx, {
				path: runtime.variant.probePath,
				probe: async (modelId) => {
					const result = await runtime.probeService.probe(modelId, true);
					if (result.state === "ok") runtime.invalidate();
					return result;
				},
				clear: () => {
					runtime.probeStore.clear();
					runtime.invalidate();
				},
				refresh: async () => {
					if (stopped) return {
						state: "failed",
						reason: "plugin is stopping"
					};
					let credential;
					try {
						credential = await runtime.store.current();
					} catch (error) {
						return {
							state: "failed",
							reason: error instanceof Error ? error.message.slice(0, 300) : String(error)
						};
					}
					if (credential === void 0) {
						adoptIdentity(runtime, void 0, void 0);
						return { state: "signed-out" };
					}
					const identity = credentialIdentity(credential);
					adoptIdentity(runtime, identity, visibilityAccountOf(credential));
					await fetchCatalog(runtime, identity);
					return runtime.catalogError === void 0 ? {
						state: "refreshed",
						reason: `${runtime.catalog.current().length} models`
					} : {
						state: "failed",
						reason: runtime.catalogError
					};
				},
				setModelVisibility: async (modelId, visible, expectedAccount) => {
					const account = runtime.account();
					if (account === void 0) return {
						state: "failed",
						reason: "model visibility needs a signed-in account with a stable user id"
					};
					if (expectedAccount !== account) return {
						state: "stale-account",
						reason: "the signed-in account changed"
					};
					try {
						runtime.visibilityStore.setVisible(account, modelId, visible);
					} catch (error) {
						return {
							state: "failed",
							reason: error instanceof Error ? error.message.slice(0, 300) : String(error)
						};
					}
					runtime.invalidate();
					return { state: "updated" };
				}
			}, probeKey);
			registerWorkBuddyCheckinRoute(webCtx, {
				path: runtime.variant.checkinPath,
				checkin: runtime.checkin
			});
		};
		for (const runtime of runtimes) mountRuntimeRoutes(runtime);
	});
	/**
	* Attribute an observed response cost to the message that caused it.
	*
	* The two halves of the key are produced by different layers and in either
	* order, so this is deliberately a join rather than a straight read:
	*
	* - the **shim** sees `usage.credit` on the stream and knows the upstream
	*   response id (`cmb-…`), but nothing about DSH's message ids;
	* - the **session log** records the assistant message with its DSH
	*   `messageId` and, inside `source.replayState.response.responseId`, that
	*   same upstream id.
	*
	* The session event normally lands *after* the stream's final frame (the
	* message is appended once the stream settles), so `creditLog.lookup` usually
	* hits. `creditLog.await` covers the opposite interleaving — a response whose
	* final frame arrives after its message was appended — instead of leaving
	* that message permanently unlabelled.
	*
	* Only variants' own provider routes are considered: the response id is
	* matched against each variant's own log, so a DeepSeek-account message can
	* never be charged a WorkBuddy cost.
	*/
	ctx.inject(["sessions"], (sessionCtx) => {
		sessionCtx.on("session/event", (session, event) => {
			if (event.type !== "assistant/message") return;
			const data = event.data;
			const provider = data.message?.source?.provider;
			const runtime = typeof provider === "string" ? runtimes.find((candidate) => candidate.variant.id === provider) : void 0;
			if (runtime === void 0) return;
			const sessionId = session.id;
			attributeCredit(runtime.creditLog, runtime.creditIndex, sessionId, data);
		});
	});
	for (const runtime of runtimes) runtime.checkin.start();
	ctx.effect(() => () => {
		stopped = true;
		for (const timer of timers) clearInterval(timer);
		timers.length = 0;
		for (const runtime of runtimes) runtime.checkin.dispose();
		clearHostHeartbeat();
	});
	/**
	* Fetch one variant's catalog for the current credential.
	*
	* Shared by the credential sweep and the card's manual refresh, and written
	* so that concurrent callers cost one request and cannot interleave badly:
	*
	* - **One request at a time.** A second caller joins the in-flight fetch
	*   instead of starting its own (spec §5: one catalog request per variant at
	*   a time).
	* - **Generation-checked write-back.** The request records the generation it
	*   started under and writes nothing if the generation moved on — which is
	*   what a slow answer from a superseded account must not do. Checking only
	*   the *identity* was not enough: two refreshes for the same account can
	*   still finish out of order, and the older one would win.
	* - **`resolve()`, not `config`.** Only `resolve()` performs the locked,
	*   single-flight token renewal. Reading `config` meant an expired token
	*   made every catalog request fail until something else happened to refresh
	*   it, leaving the group on the fallback roster.
	*/
	const fetchCatalog = async (runtime, identity) => {
		const inflight = runtime.inflightFetch;
		const generation = runtime.catalogGeneration;
		if (inflight !== void 0 && inflight.identity === identity && inflight.generation === generation) return inflight.promise;
		inflight?.controller.abort();
		const controller = new AbortController();
		const run = (async () => {
			let models;
			try {
				const credential = await runtime.store.resolve();
				const resolvedIdentity = credentialIdentity(credential);
				if (resolvedIdentity !== identity) {
					adoptIdentity(runtime, resolvedIdentity, visibilityAccountOf(credential));
					await fetchCatalog(runtime, resolvedIdentity);
					return;
				}
				models = await runtime.client.fetchModels(credential, controller.signal);
				const latest = await runtime.store.current();
				const latestIdentity = latest === void 0 ? void 0 : credentialIdentity(latest);
				if (latestIdentity !== identity) {
					adoptIdentity(runtime, latestIdentity, latest === void 0 ? void 0 : visibilityAccountOf(latest));
					if (latestIdentity !== void 0) await fetchCatalog(runtime, latestIdentity);
					return;
				}
			} catch (error) {
				if (stopped || runtime.catalogGeneration !== generation) return;
				runtime.lastFetchAtMs = Date.now();
				runtime.catalogError = error instanceof Error ? error.message.slice(0, 300) : String(error);
				ctx.logger.warn(`dsh-workbuddy-bridge: ${runtime.variant.displayName} catalog unavailable; serving the fallback list`, error);
				runtime.invalidate();
				return;
			}
			if (stopped || runtime.catalogGeneration !== generation) return;
			runtime.lastFetchAtMs = Date.now();
			runtime.catalog.set([...models]);
			runtime.catalogSource = "live";
			runtime.catalogFetchedAtMs = runtime.client.lastCatalog?.fetchedAtMs ?? Date.now();
			runtime.catalogError = void 0;
			if (lastIdentities.get(runtime.variant.id) === identity) runtime.savedCatalogs.set(identity, {
				source: runtime.client.lastCatalog?.source ?? "unknown",
				fetchedAtMs: runtime.client.lastCatalog?.fetchedAtMs ?? Date.now(),
				models: [...models],
				...runtime.client.lastCatalog?.appVersion === void 0 ? {} : { appVersion: runtime.client.lastCatalog.appVersion.version }
			});
			runtime.invalidate();
		})().finally(() => {
			if (runtime.inflightFetch?.promise === run) runtime.inflightFetch = void 0;
		});
		runtime.inflightFetch = {
			identity,
			generation,
			controller,
			promise: run
		};
		return run;
	};
	/**
	* Reconcile one variant with its credentials.
	*
	* Four transitions matter, and each is a different action:
	*
	* - **none → some** (first sighting): reveal the group and fetch a catalog.
	* - **none → some, identity changed**: additionally drop the previous
	*   account's observations, so another user's probe answers cannot be read as
	*   the new account's.
	* - **some → none**: hide the group and stop serving its models.
	* - **same identity**: nothing to do — the store refreshes tokens on demand,
	*   and re-fetching on every rotation would hit the catalog endpoint for no
	*   new information.
	*/
	const syncVariant = async (runtime) => {
		if (stopped || !runtime.registered) return;
		const credential = await readCredential(runtime);
		if (stopped) return;
		if (credential === void 0) {
			adoptIdentity(runtime, void 0, void 0);
			return;
		}
		const identity = credentialIdentity(credential);
		if (lastIdentities.get(runtime.variant.id) === identity && runtime.catalog.isVisible()) {
			const stale = runtime.catalogSource !== "live";
			const due = Date.now() - runtime.lastFetchAtMs >= credentialPollMs() * CATALOG_RETRY_SWEEPS;
			if (stale && due) await fetchCatalog(runtime, identity);
			return;
		}
		adoptIdentity(runtime, identity, visibilityAccountOf(credential));
		await fetchCatalog(runtime, identity);
	};
	/**
	* Read a variant's credential, reporting a refusal instead of swallowing it.
	*
	* A region mismatch or an unreadable file is *reported*, not treated as
	* "signed out": the user needs to know which file to fix, and the difference
	* between "no credential" and "a credential I refused" is exactly what the
	* card's reason codes are for.
	*
	* @returns the credential, or `undefined` when there is none to use.
	*/
	const readCredential = async (runtime) => {
		try {
			return await runtime.store.current();
		} catch (error) {
			ctx.logger.warn(`dsh-workbuddy-bridge: ${runtime.variant.displayName} credential read failed`, error);
			return;
		}
	};
	/**
	* Adopt a variant's account **before its provider registers**.
	*
	* Registration and revelation used to happen in the other order: the adapter
	* registered first (reading a catalog that was still hidden, so it built
	* *zero* models), and the first credential sweep revealed the group afterwards
	* in a fire-and-forget `syncAll()`. Between those two moments
	* `ctx.llm.listProviders()` named the provider while `resolveModelInfo`
	* answered `UNKNOWN_MODEL` for every one of its models — invisible in the
	* picker, but a session that already had one of those models selected (a
	* restored conversation, or `agent-default-model`) failed on its first
	* message. The window is tens of milliseconds here and much longer on a real
	* machine: macOS unlocks the credential through Spotlight and the app's
	* Electron, Windows goes through `reg query` and at-rest decryption, and
	* either can sit on a slow or networked drive.
	*
	* Adopting first closes it: when the provider appears, its catalog is already
	* visible, so the models exist from the first read. Nothing is lost when the
	* read fails or nobody is signed in — the variant registers hidden exactly as
	* it does today, and the poll reveals it later.
	*
	* @see .agents/notes/2026-10-02-startup-window-fix-direction.md
	*/
	const primaryUidOf = (baseVariant) => runtimes.find((candidate) => candidate.slot === void 0 && candidate.baseVariant.id === baseVariant.id)?.uid;
	const adoptBeforeRegistering = async (runtime) => {
		runtime.duplicateAccount = false;
		const credential = await readCredential(runtime);
		if (stopped) return;
		if (credential !== void 0) runtime.uid = credential.uid;
		if (credential !== void 0 && runtime.slot !== void 0) {
			const primaryUid = primaryUidOf(runtime.baseVariant);
			if (primaryUid !== void 0 && primaryUid === credential.uid) {
				runtime.duplicateAccount = true;
				return;
			}
		}
		if (credential !== void 0) await rememberWorkBuddyAccount(runtime.baseVariant, credential);
		adoptIdentity(runtime, credential === void 0 ? void 0 : credentialIdentity(credential), credential === void 0 ? void 0 : visibilityAccountOf(credential));
	};
	/**
	* Reconcile the account slots against the documents on disk.
	*
	* Runs on every credential sweep so a sign-in (or a removed document) takes
	* effect without restarting DSH:
	*
	* - a document that appeared since the last sweep becomes a runtime, adopts
	*   its identity, mounts its card routes, and registers its own provider;
	* - a document that went away has its provider released and its runtime
	*   dropped, so the picker does not keep a group for an account that is gone;
	* - a slot that duplicates the signed-in account stays suppressed until the
	*   desktop signs into someone else — then it registers like any other.
	*
	* Guarded rather than re-entrant: a sweep that overlaps the previous one
	* returns immediately, so two registrations for the same uid can never race.
	*/
	const reconcileSlots = async () => {
		if (stopped || reconciling) return;
		if (config().discoverAccounts !== true) return;
		reconciling = true;
		try {
			for (const base of WORKBUDDY_VARIANTS) {
				const primary = runtimes.find((candidate) => candidate.slot === void 0 && candidate.baseVariant.id === base.id);
				if (primary !== void 0) {
					const current = await readCredential(primary);
					if (stopped) return;
					if (current !== void 0) primary.uid = current.uid;
					else delete primary.uid;
				}
				const slots = readWorkBuddyAccountSlots(base);
				const present = new Set(slots.map((slot) => slot.path));
				for (const runtime of [...runtimes]) {
					if (runtime.slot === void 0 || runtime.baseVariant.id !== base.id) continue;
					if (present.has(runtime.slot.path)) continue;
					const index = runtimes.indexOf(runtime);
					if (index >= 0) runtimes.splice(index, 1);
					runtime.checkin.dispose();
					adoptIdentity(runtime, void 0, void 0);
					runtime.release?.();
					lastIdentities.delete(runtime.variant.id);
					lastAccounts.delete(runtime.variant.id);
				}
				for (const slot of slots) {
					const existing = runtimes.find((runtime) => runtime.slot !== void 0 && runtime.slot.path === slot.path);
					if (existing !== void 0) {
						if (existing.duplicateAccount !== true || existing.registered) continue;
						if (primaryUidOf(base) === existing.uid) continue;
						await adoptBeforeRegistering(existing);
						if (stopped || existing.duplicateAccount === true) continue;
						mountRuntimeRoutes?.(existing);
						existing.checkin.start();
						await startVariant(ctx, existing);
						if (existing.registered) syncVariant(existing);
						continue;
					}
					const runtime = createVariantRuntime(config(), workbuddySlotVariant(base, slot), identityOf, accountOf, creditIndex, slot);
					runtimes.push(runtime);
					await adoptBeforeRegistering(runtime);
					if (stopped) return;
					if (runtime.duplicateAccount === true) {
						runtime.checkin.dispose();
						continue;
					}
					mountRuntimeRoutes?.(runtime);
					runtime.checkin.start();
					await startVariant(ctx, runtime);
					if (runtime.registered) syncVariant(runtime);
				}
			}
		} finally {
			reconciling = false;
		}
	};
	/** Run one reconcile sweep across both variants. */
	const syncAll = async () => {
		await reconcileSlots();
		for (const runtime of runtimes) await syncVariant(runtime);
	};
	/**
	* Bring both variants up, then start the credential sweep.
	*
	* The phases are ordered and deliberate: adopting an identity must finish
	* before the matching provider registers (see
	* {@link adoptBeforeRegistering}), and the catalogs are fetched after
	* registration so a fetch failure lands on an already-usable group rather than
	* on nothing. The two variants never wait on each other within a phase — one
	* slow credential read must not hold the other product's models back.
	*/
	const startAll = async () => {
		await Promise.all(runtimes.filter((runtime) => runtime.slot === void 0).map((runtime) => adoptBeforeRegistering(runtime)));
		if (stopped) return;
		await Promise.all(runtimes.filter((runtime) => runtime.slot !== void 0).map((runtime) => adoptBeforeRegistering(runtime)));
		if (stopped) return;
		await Promise.all(runtimes.filter((runtime) => runtime.duplicateAccount !== true).map(async (runtime) => startVariant(ctx, runtime)));
		if (stopped) return;
		if (runtimes.some((runtime) => runtime.registered)) writeHostHeartbeat();
		syncAll();
		const timer = setInterval(() => {
			syncAll();
		}, credentialPollMs());
		timer.unref?.();
		timers.push(timer);
	};
	startAll();
}
//#endregion
export { AI_VARIANT, CN_APP_VERSION_FILENAME, CN_VARIANT, Config, FALLBACK_CN_APP_VERSION, FALLBACK_WORKBUDDY_AI_MODELS, FALLBACK_WORKBUDDY_MODELS, PROBE_EFFORT_CANDIDATES, WORKBUDDY_APP_VERSION_FILENAME, WORKBUDDY_AUTH_FILENAME, WORKBUDDY_AUTH_FILE_ENV, WORKBUDDY_CATALOG_FILENAME, WORKBUDDY_CREDIT_PATH, WORKBUDDY_HOST_HEARTBEAT_FILENAME, WORKBUDDY_PROBE_FILENAME, WORKBUDDY_PROVIDER, WORKBUDDY_STREAM_IDLE_TIMEOUT_MS, WORKBUDDY_VARIANTS, WORKBUDDY_VISIBILITY_FILENAME, WorkBuddyCatalog, WorkBuddyCatalogStore, WorkBuddyCredentialStore, WorkBuddyCreditLog, WorkBuddyProbeService, WorkBuddyProbeStore, WorkBuddySessionCreditIndex, WorkBuddyUpstreamClient, WorkBuddyVisibilityStore, appUserAgent, apply, chatUserAgent, classifyUpstreamError, clearHostHeartbeat, createWorkBuddyAdapter, createWorkBuddyShim, defaultDesktopAuthCandidates, defaultDesktopAuthPath, desktopAuthCandidatesFor, fallbackChatIdentity, fingerprintModel, inject, installedAppVersion, isHeartbeatProcessAlive, modelWithCurrentPromotion, name, normalizeCredits, parseModelCatalog, parseWorkBuddyAuth, prepareChatBody, prepareInternationalChatBody, probeModel, processStartTimeMs, randomSentinel, readBundleVersion, readCliVersion, readHostHeartbeat, regionOf, registerWorkBuddyCreditRoute, resolveAppVersion, resolveChatIdentity, validAppVersion, validCliVersion, variantFor, visibilityAccountOf, workBuddyCreditHandler, workBuddySessionCredits, workbuddyCatalogPath, workbuddyHostHeartbeatPath, workbuddyOwnAuthPath, workbuddyProbePath, workbuddyVisibilityPath };
