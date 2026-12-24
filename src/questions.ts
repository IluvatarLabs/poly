// Questions an agent asks with choices, and what Codex offers on its requests for approval (agent-questions.mjs,
// codex-requests.mjs). Claude's AskUserQuestion and Codex's request_user_input arrive in their own shapes and are kept
// in one; answers are one list of strings per question and go back in each agent's shape.
import { PolyError, type ApprovalChoice } from './contract.ts';
import type { Question } from './worker-types.ts';

const RECOMMENDED = /\s*\(recommended\)\s*$/i;
// Each text as the agent gave it, whole: no length, count or clipping of Poly's (Codex carries
// full strings and vectors, `protocol/src/request_user_input.rs`; Claude's own schema bounds its questions).
const text = (value: unknown) => (typeof value === 'string' ? value : '');
const reject = (message: string): never => { throw new PolyError('invalid', message); };

/** A link a question may offer: HTTPS, or HTTP to a local address, with no credentials. Otherwise ''. */
export function webLink(value: unknown): string {
  try {
    const url = new URL(String(value));
    const local = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    return !url.username && !url.password && (url.protocol === 'https:' || local) ? url.href : '';
  } catch {
    return '';
  }
}

interface RawQuestion { id?: unknown; header?: unknown; question?: unknown; options?: unknown; multiple?: unknown; other?: unknown; secret?: unknown; link?: unknown }

/** What the person sees: text only, whole, and only questions that ask something. */
export function cleanQuestions(list: unknown): Question[] {
  // MCP fields are already shaped by elicitationQuestions, with the native schema intact. The chat-question limits
  // do not apply to forms (Codex mcp_server_elicitation.rs parse_fields_from_schema).
  if (Array.isArray(list) && list.length && list.every(item => item?.field?.schema && typeof item.id === 'string')) return list as Question[];
  const items = Array.isArray(list) ? (list as RawQuestion[]) : [];
  return items.map((item, index): Question => {
    const labels = new Set<string>();
    const options: Question['options'] = [];
    const offered = Array.isArray(item?.options) ? (item.options as { label?: unknown; description?: unknown }[]) : [];
    for (const option of offered) {
      const label = text(option?.label);
      if (!label.trim() || labels.has(label)) continue;
      labels.add(label);
      options.push({ label, description: text(option?.description), recommended: RECOMMENDED.test(label) });
    }
    const link = webLink(item?.link);
    return {
      id: text(item?.id) || `q${index + 1}`,
      header: text(item?.header),
      question: text(item?.question),
      options,
      multiple: item?.multiple === true && options.length > 1,
      other: item?.other === true || !options.length,
      secret: item?.secret === true,
      ...(link ? { link } : {}),
    };
  }).filter(item => item.question.trim());
}

type ClaudeQuestionInput = { questions?: { header?: unknown; question?: string; options?: unknown; multiSelect?: unknown }[] };

/** Claude asks 1 to 4 questions and always allows an answer in the person's own words. */
export function claudeQuestions(input: ClaudeQuestionInput | null | undefined): Question[] {
  const asked = Array.isArray(input?.questions) ? input.questions : [];
  return cleanQuestions(asked.map(item => ({ header: item?.header, question: item?.question, options: item?.options, multiple: item?.multiSelect === true, other: true })));
}

// Claude Code's own answer for a question its person left unanswered, which its model reads as no answer (CLI 2.1.334,
// `GQr`, beside `ask_user_question_unanswered_v1`'s description).
const NO_ANSWER = '[No preference]';

/**
 * Claude reads each answer by its question's text; several choices are one comma-separated answer (`sdk-tools.d.ts`,
 * `AskUserQuestionOutput`): the user's own words beside a choice go as that question's
 * `annotations` notes, alone as its answer; a question left unanswered is answered as Claude Code's own screen answers it,
 * and marked so (`unanswered: 'skipped'`) where the CLI says it takes that (`sdk.d.ts`, `ask_user_question_unanswered_v1`).
 */
export function claudeAnswers(input: ClaudeQuestionInput | null | undefined, answers: string[][], unanswered = false): { answers: Record<string, string>; annotations?: Record<string, { notes?: string; unanswered?: 'skipped' }> } {
  const asked = input?.questions || [];
  const annotations: Record<string, { notes?: string; unanswered?: 'skipped' }> = {};
  const given = Object.fromEntries(asked.map((item, index) => {
    const key = String(item.question);
    const labels = new Set((Array.isArray(item.options) ? item.options as { label?: unknown }[] : []).map(option => text(option?.label)));
    const values = answers[index] || [];
    const chosen = values.filter(value => labels.has(value));
    const own = values.filter(value => !labels.has(value));
    if (chosen.length && own.length) annotations[key] = { notes: own.join('\n') };
    if (!values.length && unanswered) annotations[key] = { unanswered: 'skipped' };
    return [key, values.length ? (chosen.length ? chosen : own).join(', ') : NO_ANSWER];
  }));
  return { answers: given, ...(Object.keys(annotations).length ? { annotations } : {}) };
}

type CodexQuestionParams = { questions?: { id?: unknown; header?: unknown; question?: unknown; options?: unknown; isOther?: unknown; isSecret?: unknown }[] };

/** Codex names each question; options are optional, and a question may allow a free answer or hide it. */
export function codexQuestions(params: CodexQuestionParams | null | undefined): Question[] {
  const asked = Array.isArray(params?.questions) ? params.questions : [];
  return cleanQuestions(asked.map(item => ({
    id: item?.id, header: item?.header, question: item?.question, options: item?.options || [], other: item?.isOther === true, secret: item?.isSecret === true,
  })));
}

/** Newer Codex attaches optional, non-blocking questions to an agent message: titles and string options. */
export function codexAsyncQuestions(questions: unknown): Question[] {
  const asked = Array.isArray(questions) ? (questions as { title?: unknown; options?: unknown }[]) : [];
  return cleanQuestions(asked.map((item, index) => ({
    id: `q${index + 1}`,
    question: item?.title,
    other: true,
    options: Array.isArray(item?.options) ? (item.options as unknown[]).map(label => ({ label })) : [],
  })));
}

/**
 * Skipped questions go back unanswered, so Codex carries on with its own judgement. The user's
 * own words go as Codex's own screen sends them, after the choice, as `user_note: …` (`tui/src/bottom_pane/
 * request_user_input/mod.rs`, `submit_answers`); a question left unanswered goes with no answer.
 */
export function codexAnswers(params: CodexQuestionParams | null | undefined, answers: string[][] | null): { answers: Record<string, { answers: string[] }> } {
  if (!answers) return { answers: {} };
  return { answers: Object.fromEntries((params?.questions || []).map((item, index) => {
    const labels = new Set((Array.isArray(item.options) ? item.options as { label?: unknown }[] : []).map(option => text(option?.label)));
    const values = answers[index] || [];
    return [String(item.id), { answers: [...values.filter(value => labels.has(value)), ...values.filter(value => !labels.has(value)).map(value => `user_note: ${value}`)] }];
  })) };
}

export interface CursorQuestionOption { id: string; label: string }
export interface CursorQuestion { id: string; prompt: string; options: CursorQuestionOption[]; allowMultiple?: boolean }
export interface CursorAskQuestionParams { sessionId?: string; toolCallId?: string; questions?: CursorQuestion[] }

/**
 * Cursor's ACP `cursor/ask_question` extension: validates unique non-empty question/option ids and prompts, then
 * maps onto Poly's shared question shape (`other: false` because Cursor's response carries `selectedOptionIds` alone).
 * Returns null when the request params are malformed.
 */
export function cursorQuestions(params: CursorAskQuestionParams | null | undefined): Question[] | null {
  if (typeof params?.toolCallId !== 'string' || !params.toolCallId.trim()) return null;
  const asked = Array.isArray(params.questions) ? params.questions : [];
  if (!asked.length) return null;
  const questionIds = new Set<string>();
  const raw: RawQuestion[] = [];
  for (const item of asked) {
    if (!item || typeof item !== 'object') return null;
    if (typeof item.id !== 'string' || !item.id.trim() || questionIds.has(item.id)) return null;
    if (typeof item.prompt !== 'string' || !item.prompt.trim()) return null;
    if (!Array.isArray(item.options) || !item.options.length) return null;
    const optionIds = new Set<string>();
    const options: { label: string }[] = [];
    for (const option of item.options) {
      if (!option || typeof option !== 'object') return null;
      if (typeof option.id !== 'string' || !option.id.trim() || optionIds.has(option.id)) return null;
      if (typeof option.label !== 'string' || !option.label.trim()) return null;
      optionIds.add(option.id);
      options.push({ label: option.label });
    }
    questionIds.add(item.id);
    raw.push({
      id: item.id,
      question: item.prompt,
      options,
      multiple: item.allowMultiple === true,
      other: false,
    });
  }
  const cleaned = cleanQuestions(raw);
  return cleaned.length === asked.length && cleaned.every(item => item.options.length > 0) ? cleaned : null;
}

/**
 * Formats Poly's answers back into Cursor's `cursor/ask_question` JSON-RPC result:
 * `{ outcome: { outcome: 'answered', answers: [{ questionId, selectedOptionIds }] } }` or
 * `{ outcome: { outcome: 'skipped', reason } }` when skipped/cancelled.
 */
export function cursorAnswers(
  params: CursorAskQuestionParams | null | undefined,
  answers: string[][] | null,
): { outcome: { outcome: 'skipped'; reason: string } } | { outcome: { outcome: 'answered'; answers: { questionId: string; selectedOptionIds: string[] }[] } } {
  if (!answers) {
    return {
      outcome: {
        outcome: 'skipped',
        reason: 'the question was cancelled or went unanswered',
      },
    };
  }
  const asked = Array.isArray(params?.questions) ? params.questions : [];
  return {
    outcome: {
      outcome: 'answered',
      answers: asked.map((item, index) => {
        const picked = new Set(answers[index] || []);
        const selectedOptionIds = (Array.isArray(item.options) ? item.options : [])
          .filter(option => picked.has(option.label))
          .map(option => option.id);
        return { questionId: item.id, selectedOptionIds };
      }),
    },
  };
}

/**
 * The user's answers, one list per question: the options' labels chosen, and their own words, beside a choice as its
 * note or alone where the question takes a free answer; an empty list leaves that question unanswered (Codex's
 * own screen submits with unanswered questions; Claude marks them). Their words are kept whole, lines and
 * all, with no length of Poly's. Null skips them all.
 */
export function checkAnswers(questions: Question[], answers: unknown): string[][] | null {
  if (answers === null) return null;
  if (!Array.isArray(answers) || answers.length !== questions.length) reject('Answer each question, or skip them.');
  return questions.map((question, index) => {
    const values = (answers as unknown[])[index];
    if (question.field) {
      if (!Array.isArray(values) || values.length > 1 || !values.every(value => typeof value === 'string')) reject('Send a value for each form field.');
      readField(question.field, values as string[]);
      return values as string[];
    }
    const name = `“${question.header || question.question}”`;
    if (!Array.isArray(values) || !values.every(value => typeof value === 'string')) reject('Answer each question, or skip them.');
    const labels = new Set(question.options.map(option => option.label));
    const picked = [...new Set((values as string[]).filter(value => labels.has(value) || value.trim()))];
    const chosen = picked.filter(value => labels.has(value));
    const own = picked.filter(value => !labels.has(value));
    if (!question.multiple && chosen.length > 1) reject(`Choose one answer for ${name}.`);
    if (own.length && !chosen.length && !question.other) reject(`Choose one of the options for ${name}, or add your words to one.`);
    if (own.length > 1) reject(`Write one answer of your own for ${name}.`);
    return [...chosen, ...own.map(value => value.trim())];
  });
}

// Codex's requests. Codex reads an unanswered request as a rejection, so each gets a real answer: an approval offers what
// Codex's own CLI offers for it, in the CLI's words, and what a server needs from the person is shown as a question.
const DETAILS = 4000;
const oneLineOf = (value: unknown, max = 200) => (typeof value === 'string' ? value : '').trim().slice(0, max);
const shown = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value) ?? '');
const clipped = (text: string) => (text.length > DETAILS ? `${text.slice(0, DETAILS)}\n… (cut here)` : text);
const elicitationAnswer = (action: 'accept' | 'decline' | 'cancel', content: unknown = null, meta: Record<string, unknown> | null = null) => ({ action, content, _meta: meta });

/**
 * One choice Codex offers on a request for approval, and the answer that takes it. Every list holds
 * the refusal; `runCodex` puts the choices to the user and answers with the reply of the one taken.
 */
export interface Offer { choice: ApprovalChoice; reply: unknown }
const offer = (id: string, kind: ApprovalChoice['kind'], label: string, reply: unknown): Offer => ({ choice: { id, kind, label }, reply });

type Decision = string | Record<string, { execpolicy_amendment?: unknown; network_policy_amendment?: { action?: unknown } } | undefined>;
export interface CommandParams { availableDecisions?: unknown; networkApprovalContext?: unknown; additionalPermissions?: unknown }

// A policy amendment's command as its CLI shows it: a shell's script alone, else its words (`tui/src/exec_command.rs:12-17`).
const commandPrefix = (argv: unknown) => {
  const words = Array.isArray(argv) ? argv.map(String) : [];
  return words.length === 3 && /^-l?c$/.test(words[1]) ? words[2] : words.join(' ');
};

/**
 * A command's choices: the decisions Codex lists with the request, in its order, labelled as its CLI labels them
 * (`tui/src/bottom_pane/approval_overlay.rs:859-945` at `rust-v0.167.0`). `accept` approves once, `acceptForSession` for the
 * session, and a lasting rule Codex writes (the command's policy amendment, or a host allowed for the future) always. The
 * refusal is `decline` where Codex lists it, which lets the turn go on, else `cancel`, which ends it, as its CLI's Esc does
 * (`:527`). The app-server lists them to a client on its experimental API, as Poly's is
 * (`app-server/src/bespoke_event_handling.rs:675-800`); without a list, its CLI's own for a command: accept and cancel.
 */
export function commandOffers(params: CommandParams): Offer[] {
  const network = Boolean(params?.networkApprovalContext);
  const listed = (Array.isArray(params?.availableDecisions) ? params.availableDecisions : ['accept', 'cancel']) as Decision[];
  const offers: Offer[] = [];
  for (const decision of listed) {
    const name = typeof decision === 'string' ? decision : Object.keys(decision ?? {})[0] ?? '';
    const detail = typeof decision === 'string' ? undefined : decision?.[name];
    if (name === 'accept') offers.push(offer(name, 'once', network ? 'Yes, just this once' : 'Yes, proceed', { decision }));
    if (name === 'acceptForSession') {
      const label = network ? 'Yes, and allow this host for this conversation'
        : params.additionalPermissions ? 'Yes, and allow these permissions for this session' : "Yes, and don't ask again for this command in this session";
      offers.push(offer(name, 'session', label, { decision }));
    }
    if (name === 'acceptWithExecpolicyAmendment') {
      // Its CLI leaves out a rule it cannot show on one line.
      const prefix = commandPrefix(detail?.execpolicy_amendment);
      if (prefix && !/[\r\n]/.test(prefix)) offers.push(offer(name, 'always', `Yes, and don't ask again for commands that start with \`${prefix}\``, { decision }));
    }
    if (name === 'applyNetworkPolicyAmendment' && detail?.network_policy_amendment?.action === 'allow') {
      offers.push(offer(name, 'always', 'Yes, and allow this host in the future', { decision }));
    }
  }
  const refusal = listed.includes('decline') ? 'decline' : 'cancel';
  offers.push(offer(refusal, 'deny', refusal === 'decline' ? 'No, continue without running it' : 'No, and tell Codex what to do differently', { decision: refusal }));
  return offers;
}

/** A file change's choices: Codex lists none, so its CLI's own (`tui/src/bottom_pane/approval_overlay.rs:1042-1060`). */
export function fileChangeOffers(): Offer[] {
  return [
    offer('accept', 'once', 'Yes, proceed', { decision: 'accept' }),
    offer('acceptForSession', 'session', "Yes, and don't ask again for these files", { decision: 'acceptForSession' }),
    offer('cancel', 'deny', 'No, and tell Codex what to do differently', { decision: 'cancel' }),
  ];
}

export interface ElicitationParams {
  _meta?: { codex_approval_kind?: string; tool_title?: unknown; tool_params?: unknown; tool_params_display?: unknown; connector_name?: unknown; persist?: unknown } | null;
  message?: unknown;
  serverName?: unknown;
  mode?: unknown;
  url?: unknown;
  requestedSchema?: { type?: string; properties?: Record<string, FieldSchema>; required?: string[] };
}

export interface FieldSchema {
  type?: string; title?: unknown; description?: unknown; enum?: unknown[]; enumNames?: unknown[];
  oneOf?: { title?: unknown; const?: unknown; description?: unknown }[]; anyOf?: { title?: unknown; const?: unknown; description?: unknown }[]; items?: FieldSchema;
  default?: unknown; minimum?: number; maximum?: number; minLength?: number; maxLength?: number;
  minItems?: number; maxItems?: number; format?: string;
}

function readField(field: NonNullable<Question['field']>, values: string[]): unknown {
  const { schema, required } = field;
  if (!values.length) { if (required) reject(`${String(schema.title || 'This field')} is required.`); return undefined; }
  let value: unknown;
  try { value = JSON.parse(values[0]); } catch { return reject('Invalid form value.'); }
  const validate = (schema: FieldSchema, value: unknown): void => {
    const choices = schema.oneOf || schema.anyOf;
    const allowed = choices?.map(row => row.const) ?? schema.enum;
    if (allowed && !allowed.some(option => JSON.stringify(option) === JSON.stringify(value))) reject('Choose an offered value.');
    if (schema.type === 'boolean' && typeof value !== 'boolean') reject('Choose Yes or No.');
    if (schema.type === 'number' || schema.type === 'integer') {
      if (typeof value !== 'number' || !Number.isFinite(value) || (schema.type === 'integer' && !Number.isInteger(value))) reject('Enter a valid number.');
      if ((schema.minimum !== undefined && (value as number) < schema.minimum) || (schema.maximum !== undefined && (value as number) > schema.maximum)) reject('The number is outside the allowed range.');
    }
    if (schema.type === 'string') {
      if (typeof value !== 'string') reject('Enter text.');
      const text = value as string;
      if ((schema.minLength !== undefined && [...text].length < schema.minLength) || (schema.maxLength !== undefined && [...text].length > schema.maxLength)) reject('The text is outside the allowed length.');
      if (schema.format === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) reject('Enter an email address.');
      if (schema.format === 'uri') { try { new URL(text); } catch { reject('Enter a URL.'); } }
      if (['date', 'date-time'].includes(schema.format || '') && !Number.isFinite(Date.parse(text))) reject('Enter a valid date.');
    }
    if (schema.type === 'array') {
      if (!Array.isArray(value)) reject('Choose a list of values.');
      const entries = value as unknown[];
      if ((schema.minItems !== undefined && entries.length < schema.minItems) || (schema.maxItems !== undefined && entries.length > schema.maxItems)) reject('Choose the requested number of values.');
      for (const entry of entries) validate(schema.items || {}, entry);
    }
  };
  validate(schema, value);
  return value;
}

// A tool's own parameters are shown as text, never read as a command or a path by the approval rules.
function parameterText(meta: ElicitationParams['_meta']): string {
  const display = Array.isArray(meta?.tool_params_display) ? (meta.tool_params_display as { display_name?: unknown; name?: unknown; value?: unknown }[]) : null;
  const params = meta?.tool_params && typeof meta.tool_params === 'object' ? meta.tool_params as Record<string, unknown> : {};
  const rows = display ? display.map(row => [row?.display_name || row?.name, row?.value]) : Object.entries(params);
  return clipped(rows.map(([name, value]) => `${String(name)}: ${shown(value)}`).join('\n'));
}
const toolNamed = (message: unknown) => /run tool "([^"]+)"/.exec(String(message || ''))?.[1] || '';
// Connectors arrive through one server with an internal name, so the connector's own name is shown when it gives one.
const serverLabel = (params: ElicitationParams | null | undefined) =>
  oneLineOf(params?._meta?.connector_name, 40) || (params?.serverName === 'codex_apps' ? '' : oneLineOf(params?.serverName, 40));

export const isToolApproval = (params: ElicitationParams | null | undefined) => params?._meta?.codex_approval_kind === 'mcp_tool_call';
export function toolApprovalRequest(id: string | number, params: ElicitationParams) {
  return {
    id: String(id), kind: 'mcpServer/elicitation/request', connector: serverLabel(params) || 'A connector',
    title: oneLineOf(params?._meta?.tool_title) || toolNamed(params?.message) || 'A tool', details: parameterText(params?._meta),
  };
}
/**
 * A tool call's choices, as its CLI offers them: Allow; Allow for this session and Always allow where Codex lists them in
 * `_meta.persist`, answered with that mode; and Cancel, its one refusal of a tool call, which says the user cancelled
 * (`tui/src/bottom_pane/mcp_server_elicitation.rs:258-306`, `:1181-1205`).
 */
export function toolApprovalOffers(params: ElicitationParams): Offer[] {
  const persist = params?._meta?.persist;
  const listed = (mode: string) => persist === mode || (Array.isArray(persist) && persist.includes(mode));
  return [
    offer('accept', 'once', 'Allow', elicitationAnswer('accept', {})),
    ...(listed('session') ? [offer('accept_session', 'session', 'Allow for this session', elicitationAnswer('accept', {}, { persist: 'session' }))] : []),
    ...(listed('always') ? [offer('accept_always', 'always', 'Always allow', elicitationAnswer('accept', {}, { persist: 'always' }))] : []),
    offer('cancel', 'deny', 'Cancel', elicitationAnswer('cancel', null, { codex_approval_cancellation_reason: 'user' })),
  ];
}

type ToolQuestionParams = { questions?: { id?: unknown; question?: unknown; options?: { label?: unknown }[] }[] };
/** The same approval as a question, when Codex's elicitation feature is off. */
export const isToolApprovalQuestion = (params: ToolQuestionParams | null | undefined) =>
  params?.questions?.length === 1 && /^mcp_tool_call_approval_/.test(String(params.questions[0]?.id));
export function toolQuestionRequest(id: string | number, params: ToolQuestionParams) {
  const text = String(params.questions?.[0]?.question || '');
  const connector = oneLineOf(/^Allow (?:the )?(.+?)(?: MCP server)? to run tool/.exec(text)?.[1]) || 'An MCP server';
  return { id: String(id), kind: 'item/tool/requestUserInput', connector, title: oneLineOf(toolNamed(text)) || 'A tool', details: '' };
}
/**
 * The same choices as the question's options, in Codex's words (`core/src/mcp_tool_call.rs:1517-1520`, `:2040-2060`); the
 * answer names the option taken. An answer naming no option cancels the call (`:2330-2357`), so that is the refusal
 * where no option refuses.
 */
export function toolQuestionOffers(params: ToolQuestionParams): Offer[] {
  const question = params.questions?.[0] ?? {};
  const labels = (question.options || []).map(option => String(option?.label));
  const answer = (picked: string[]) => ({ answers: { [String(question.id)]: { answers: picked } } });
  const kinds: [ApprovalChoice['kind'], RegExp][] = [
    ['once', /^(?:allow|approve)(?: once)?$/i], ['session', /^allow for this session$/i], ['always', /^allow and don't ask me again$/i], ['deny', /^(?:cancel|deny|decline)$/i],
  ];
  const offers = kinds.flatMap(([kind, words]) => {
    const label = labels.find(value => words.test(value));
    return label ? [offer(label, kind, label, answer([label]))] : [];
  });
  return offers.some(entry => entry.choice.kind === 'deny') ? offers : [...offers, offer('cancel', 'deny', 'Cancel', answer([]))];
}

export interface PermissionsParams {
  permissions?: { network?: { enabled?: boolean } | null; fileSystem?: { read?: string[]; write?: string[]; entries?: unknown[] } | null };
  cwd?: string;
  reason?: unknown;
}
export function permissionsRequest(id: string | number, params: PermissionsParams) {
  const { network, fileSystem } = params?.permissions || {};
  const wanted = [network?.enabled ? 'Network access' : '', fileSystem ? 'Access to files' : ''].filter(Boolean);
  const paths: string[] = [];
  if (fileSystem) {
    for (const [name, list] of [['Read', fileSystem.read], ['Write', fileSystem.write]] as const) if (list?.length) paths.push(`${name}: ${list.join(', ')}`);
    if (fileSystem.entries?.length) paths.push(`Paths: ${shown(fileSystem.entries)}`);
  }
  const reason = oneLineOf(params?.reason, 1000);
  return {
    id: String(id), kind: 'item/permissions/requestApproval', ...(params?.cwd ? { cwd: params.cwd } : {}),
    title: wanted.join(' and ') || 'More access', details: clipped([reason && `Reason: ${reason}`, ...paths].filter(Boolean).join('\n')),
  };
}
/**
 * Exactly what was asked for, for this turn or for the session, or nothing, as its CLI offers them
 * (`tui/src/bottom_pane/approval_overlay.rs:1062-1094`).
 */
export function permissionsOffers(params: PermissionsParams): Offer[] {
  const permissions: Record<string, unknown> = {};
  const wanted = params?.permissions || {};
  if (wanted.network) permissions.network = wanted.network;
  if (wanted.fileSystem) permissions.fileSystem = wanted.fileSystem;
  return [
    offer('turn', 'once', 'Yes, grant these permissions for this turn', { permissions, scope: 'turn' }),
    offer('session', 'session', 'Yes, grant these permissions for this session', { permissions, scope: 'session' }),
    offer('deny', 'deny', 'No, continue without permissions', { permissions: {}, scope: 'turn' }),
  ];
}

/** What a server asks of the person, as questions, and how the answers go back. Null when it cannot be shown. */
export function elicitationQuestions(params: ElicitationParams): { questions: unknown[]; respond: (answers: string[][] | null) => unknown } | null {
  const message = oneLineOf(params?.message, 1000);
  const header = serverLabel(params);
  const confirm = (confirmed: string, refused: string, content: unknown, extra: Record<string, unknown> = {}) => ({
    questions: [{ id: 'confirm', header, question: message || 'Continue?', options: [{ label: confirmed }, { label: refused }], ...extra }],
    respond: (answers: string[][] | null) => (!answers ? elicitationAnswer('cancel') : answers[0]?.[0] === confirmed ? elicitationAnswer('accept', content) : elicitationAnswer('decline')),
  });
  if (params?.mode === 'url') {
    const link = webLink(params.url);
    return link ? confirm('Done', 'Cancel', null, { link }) : null;
  }
  const fields = params?.mode === 'form' ? Object.entries(params.requestedSchema?.properties || {}) : null;
  // A form with nothing to fill in is a confirmation. Native primitive schemas have no six-field limit.
  if (fields?.length === 0) return confirm('Continue', 'Cancel', {});
  if (!fields || fields.some(([, schema]) => !['string', 'number', 'integer', 'boolean', 'array'].includes(schema.type || '')
    || (schema.type === 'array' && !schema.items?.enum && !schema.items?.anyOf && !schema.items?.oneOf))) return null;
  // The server and its own words lead the form, as both terminals show them above its fields: Claude Code's
  // "MCP Server “<name>” requests your input" over the request's message (its `ElicitationDialog`), Codex's
  // "Server: <name>" over it (`tui/src/bottom_pane/mcp_server_elicitation.rs` `current_prompt_text`).
  const ready: Question[] = fields.map(([name, schema], index) => ({
    id: name, header: String(schema.title || name), question: String(schema.description || schema.title || name),
    options: [], multiple: false, other: true, secret: false,
    field: { schema, required: params.requestedSchema?.required?.includes(name) === true },
    ...(index === 0 && (header || message) ? { intro: { server: header, message } } : {}),
  }));
  return {
    questions: ready,
    respond: answers => {
      if (!answers) return elicitationAnswer('cancel');
      const content: Record<string, unknown> = Object.create(null);
      for (const [index, [name]] of (fields as [string, FieldSchema][]).entries()) {
        const value = readField(ready[index].field!, answers[index]);
        if (value !== undefined) content[name] = value;
      }
      return elicitationAnswer('accept', content);
    },
  };
}
export const elicitationCancelled = () => elicitationAnswer('cancel');
/**
 * An agent's own questions, which reach a client as a form: Antigravity's `ask_question` (agy 1.6.3), each `qN` with its
 * choices and beside it `qN_other` for the person's own words; OpenCode's `question` (2.5.1), the same with `qN_custom`, which
 * it leaves out where the words of the question look like a secret's, and its header as the title over the question; it may have no choices. Shown as
 * every agent's questions are, and answered by those fields. Null for any other form, which `elicitationQuestions` shows as one.
 */
export function formQuestions(params: ElicitationParams): { questions: unknown[]; respond: (answers: string[][] | null) => unknown } | null {
  const fields = params?.mode === 'form' ? params.requestedSchema?.properties ?? {} : {};
  const names = Object.keys(fields).filter(name => /^q\d+$/.test(name));
  const choices = (name: string) => fields[name].oneOf ?? fields[name].items?.anyOf ?? [];
  const words = (name: string) => [`${name}_other`, `${name}_custom`].find(field => fields[field]);
  if (!names.length || !names.every(name => choices(name).length || words(name)) || names.length + names.filter(words).length !== Object.keys(fields).length) return null;
  return {
    questions: names.map(name => ({
      id: name, ...(fields[name].description ? { header: fields[name].title, question: fields[name].description } : { question: fields[name].title }),
      options: choices(name).map(row => ({ label: row.title, description: row.description })), multiple: fields[name].type === 'array', other: Boolean(words(name)),
    })),
    respond: answers => {
      if (!answers) return elicitationAnswer('cancel');
      const content: Record<string, unknown> = {};
      names.forEach((name, index) => {
        const values = answers[index] ?? [];
        const picked = choices(name).filter(row => values.includes(text(row.title))).map(row => row.const);
        const own = values.find(value => !choices(name).some(row => text(row.title) === value));
        if (picked.length) content[name] = fields[name].type === 'array' ? picked : picked[0];
        if (own && words(name)) content[words(name)!] = own;
      });
      return elicitationAnswer('accept', content);
    },
  };
}
export const cannotShow = (params: ElicitationParams, cli = 'Codex') => {
  const detail = oneLineOf(params?.message, 300);
  return `${serverLabel(params) || 'A connector'} asked for something this app can't show, so it was cancelled${detail ? `: ${detail}` : '.'} To answer it, run this from ${cli} directly.`;
};

/** What the timeline shows for a connector or MCP tool: its input while it runs, then its answer or why it failed. */
export function toolCallOutcome(item: { error?: { message?: unknown } | null; result?: { content?: unknown } | null; status?: string; arguments?: unknown }): unknown {
  if (item.error?.message) return String(item.error.message);
  const parts = Array.isArray(item.result?.content) ? (item.result.content as { type?: string; text?: string }[]) : [];
  const text = parts.filter(part => part?.type === 'text').map(part => part.text).join('\n');
  if (text) return clipped(text);
  return item.status === 'inProgress' ? item.arguments : '';
}
