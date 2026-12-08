import * as vscode from 'vscode';
import { LanguageClient, Middleware } from 'vscode-languageclient/node';

/* ------------------------------------------------------------------ */
/* Wire format of the embedded documents notification (server -> client) */
/* ------------------------------------------------------------------ */

interface LspPosition { line: number; character: number }
interface LspRange { start: LspPosition; end: LspPosition }

export interface EmbeddedDocument {
  /** Stable id of the region (used to build a stable virtual URI). */
  uri: string;
  languageId: string;
  ranges: LspRange[];
}

export interface EmbeddedDocumentsParams {
  textDocument: { uri: string; version?: number };
  documents: EmbeddedDocument[];
}

/** Diagnostic computed for a virtual document (positions in the virtual document). */
export interface EmbeddedDiagnostic {
  range: LspRange;
  message: string;
  /** LSP severity: 1 error, 2 warning, 3 information, 4 hint */
  severity: number;
  source?: string;
  code?: string | number;
}

/**
 * Optional hook: how to obtain diagnostics for a language when the VS Code server for it
 * never validates virtual documents. The handler itself ships no language-specific implementation.
 */
export type DiagnosticBackend = (uri: string, text: string) => Promise<EmbeddedDiagnostic[]>;

/* ------------------------------------------------------------------ */
/* Internal model                                                      */
/* ------------------------------------------------------------------ */

interface NormalizedEmbeddedDoc {
  virtualUri: vscode.Uri;
  languageId: string;
  range: vscode.Range; // simple case: one contiguous range per virtual document
}

interface HostState {
  /** Version of the host document these regions were computed for. */
  version: number;
  docs: NormalizedEmbeddedDoc[];
  /** Resolves once every virtual document holds the expected content. */
  synced: Promise<void>;
  /** Diagnostics computed in-process (virtual coordinates) for languages whose server only pulls on tabs. */
  own: Map<string, vscode.Diagnostic[]>;
}

interface Target { embedded: NormalizedEmbeddedDoc; position: vscode.Position }

/** Max time to wait for VS Code to reload a virtual document after a content change. */
const WAIT_FOR_CONTENT_MS = 1000;

export interface EmbeddedLanguageOptions {
  /**
   * Notification sent by the host language server with the embedded documents
   * (see EmbeddedDocumentsParams), e.g. 'xml/embeddedDocuments'. Required: nothing here knows the host language.
   */
  notificationMethod: string;
  /** URI scheme of the virtual documents. Default: 'embedded'. */
  scheme?: string;
  /** Extra/override languageId -> file extension. Default: resolved from installed extensions' contributed languages. */
  extensionByLanguage?: Record<string, string>;
  /**
   * In-process diagnostics per languageId, for languages whose server does not
   * validate documents that have no editor tab (e.g. pull diagnostics). See createDefaultDiagnosticBackends().
   */
  diagnosticBackends?: Record<string, DiagnosticBackend>;
  /** Max time a request waits for the notification matching the current host version. Default: 500. */
  waitForRegionsMs?: number;
}

export function createEmbeddedLanguageHandler(context: vscode.ExtensionContext, options: EmbeddedLanguageOptions) {
  const SCHEME = options.scheme ?? 'embedded';
  const waitForRegionsMs = options.waitForRegionsMs ?? 500;
  const backends = options.diagnosticBackends ?? {};
  const extCache = new Map<string, string>();

  /** File extension for a languageId: option > contributed by an installed extension > the id itself. */
  function extensionFor(languageId: string): string {
    const cached = extCache.get(languageId);
    if (cached) return cached;
    let ext = options.extensionByLanguage?.[languageId];
    if (!ext) {
      for (const e of vscode.extensions.all) {
        const langs = e.packageJSON?.contributes?.languages as { id: string; extensions?: string[] }[] | undefined;
        const hit = langs?.find((l) => l.id === languageId && l.extensions?.length);
        if (hit) { ext = hit.extensions![0].replace(/^\./, ''); break; }
      }
    }
    ext = ext ?? languageId;
    extCache.set(languageId, ext);
    return ext;
  }
  const states = new Map<string, HostState>();                 // host uri -> state
  const byVirtual = new Map<string, { hostUri: string; doc: NormalizedEmbeddedDoc }>();
  const waiters = new Map<string, { version: number; resolve: (s: HostState | undefined) => void }[]>();
  const diagnosticCollection = vscode.languages.createDiagnosticCollection('embedded-languages');
  context.subscriptions.push(diagnosticCollection);

  /* ---------------- 1. Virtual documents: our own content provider ---------------- */

  const contents = new Map<string, string>();
  const onDidChangeContent = new vscode.EventEmitter<vscode.Uri>();
  context.subscriptions.push(
    onDidChangeContent,
    vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
      onDidChange: onDidChangeContent.event,
      provideTextDocumentContent: (uri) => contents.get(uri.toString()) ?? '',
    }),
  );

  function hash(s: string): string {
    return Math.abs(s.split('').reduce((acc, ch) => (acc * 31 + ch.charCodeAt(0)) | 0, 0)).toString(16);
  }

  /** Stable per (host, region id): inserting a region before another does not shift URIs. */
  function buildVirtualUri(hostUri: string, regionId: string, languageId: string): vscode.Uri {
    const ext = extensionFor(languageId);
    const safe = regionId.replace(/[^\w.-]/g, '_');
    return vscode.Uri.from({ scheme: SCHEME, path: `/${hash(hostUri)}/${safe}.${ext}` });
  }

  function waitForText(uri: vscode.Uri, expected: string): Promise<void> {
    return new Promise((resolve) => {
      const key = uri.toString();
      const finish = () => { sub.dispose(); clearTimeout(timer); resolve(); };
      const sub = vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.document.uri.toString() === key && e.document.getText() === expected) finish();
      });
      const timer = setTimeout(finish, WAIT_FOR_CONTENT_MS);
    });
  }

  async function syncVirtualDocument(uri: vscode.Uri, languageId: string, content: string): Promise<void> {
    const key = uri.toString();
    const changed = contents.get(key) !== content;
    contents.set(key, content);
    if (changed) onDidChangeContent.fire(uri);
    const vDoc = await vscode.workspace.openTextDocument(uri);
    if (vDoc.languageId !== languageId) await vscode.languages.setTextDocumentLanguage(vDoc, languageId);
    if (vDoc.getText() !== content) await waitForText(uri, content);
  }

  /* ---------------- 2. Coordinates: host <-> virtual ---------------- */

  function toVirtualPosition(d: NormalizedEmbeddedDoc, pos: vscode.Position): vscode.Position {
    const line = pos.line - d.range.start.line;
    const character = line === 0 ? pos.character - d.range.start.character : pos.character;
    return new vscode.Position(line, character);
  }

  function toHostPosition(d: NormalizedEmbeddedDoc, vPos: vscode.Position): vscode.Position {
    const line = d.range.start.line + vPos.line;
    const character = vPos.line === 0 ? d.range.start.character + vPos.character : vPos.character;
    return new vscode.Position(line, character);
  }

  function toHostRange(d: NormalizedEmbeddedDoc, r: vscode.Range): vscode.Range {
    return new vscode.Range(toHostPosition(d, r.start), toHostPosition(d, r.end));
  }

  function toVirtual(state: HostState, pos: vscode.Position): Target | null {
    for (const d of state.docs) {
      if (d.range.contains(pos)) return { embedded: d, position: toVirtualPosition(d, pos) };
    }
    return null;
  }

  /* ---------------- 3. Version barrier: never answer with stale regions ---------------- */

  function waitForState(hostUri: string, version: number): Promise<HostState | undefined> {
    return new Promise((resolve) => {
      const list = waiters.get(hostUri) ?? [];
      const entry = {
        version,
        resolve: (s: HostState | undefined) => { clearTimeout(timer); resolve(s); },
      };
      const timer = setTimeout(() => {
        const l = waiters.get(hostUri);
        if (l) waiters.set(hostUri, l.filter((w) => w !== entry));
        resolve(undefined);
      }, waitForRegionsMs);
      list.push(entry);
      waiters.set(hostUri, list);
    });
  }

  function releaseWaiters(hostUri: string, state: HostState): void {
    const list = waiters.get(hostUri);
    if (!list) return;
    const rest = list.filter((w) => w.version > state.version);
    list.filter((w) => w.version <= state.version).forEach((w) => w.resolve(state));
    if (rest.length) waiters.set(hostUri, rest); else waiters.delete(hostUri);
  }

  /**
   * Regions valid for the CURRENT version of `doc`, with virtual documents synced.
   * undefined = no embedded info for this document (or the server did not answer in time).
   */
  async function ready(doc: vscode.TextDocument): Promise<HostState | undefined> {
    const key = doc.uri.toString();
    let state = states.get(key);
    if (!state) return undefined; // never had regions: do not delay normal XML requests
    if (state.version !== doc.version) state = await waitForState(key, doc.version);
    if (!state) return undefined;
    await state.synced;
    return state.version === doc.version ? state : undefined;
  }

  /* ---------------- 4. Diagnostics: aggregate ALL virtual docs of a host ---------------- */

  function republish(hostUriStr: string): void {
    const state = states.get(hostUriStr);
    if (!state) return;
    const all: vscode.Diagnostic[] = [];
    for (const d of state.docs) {
      // Languages with a registered in-process backend: servers that only pull on tabs never answer for virtual docs.
      const source = backends[d.languageId]
        ? (state.own.get(d.virtualUri.toString()) ?? [])
        : vscode.languages.getDiagnostics(d.virtualUri);
      for (const diag of source) {
        const mapped = new vscode.Diagnostic(toHostRange(d, diag.range), diag.message, diag.severity);
        mapped.source = diag.source ?? d.languageId;
        mapped.code = diag.code;
        mapped.tags = diag.tags;
        all.push(mapped);
      }
    }
    diagnosticCollection.set(vscode.Uri.parse(hostUriStr), all);
  }

  context.subscriptions.push(
    vscode.languages.onDidChangeDiagnostics((e) => {
      const hosts = new Set<string>();
      for (const uri of e.uris) {
        if (uri.scheme !== SCHEME) continue;
        const entry = byVirtual.get(uri.toString());
        if (entry) hosts.add(entry.hostUri);
      }
      hosts.forEach(republish);
    }),
  );

  /* ---------------- 5. Cleanup ---------------- */

  function dropVirtual(d: NormalizedEmbeddedDoc): void {
    const k = d.virtualUri.toString();
    byVirtual.delete(k);
    contents.delete(k);
  }

  context.subscriptions.push(
    vscode.workspace.onDidCloseTextDocument((doc) => {
      const key = doc.uri.toString();
      const state = states.get(key);
      if (!state) return;
      state.docs.forEach(dropVirtual);
      states.delete(key);
      diagnosticCollection.delete(doc.uri);
    }),
  );

  /* ---------------- 6. Mapping of results (virtual -> host) ---------------- */

  function lookupVirtual(uri: vscode.Uri) { return byVirtual.get(uri.toString()); }

  function mapCompletionItem(d: NormalizedEmbeddedDoc, item: vscode.CompletionItem): vscode.CompletionItem {
    const r = item.range;
    if (r instanceof vscode.Range) {
      item.range = toHostRange(d, r);
    } else if (r) {
      item.range = { inserting: toHostRange(d, r.inserting), replacing: toHostRange(d, r.replacing) };
    }
    if (item.additionalTextEdits) {
      item.additionalTextEdits = item.additionalTextEdits.map((e) => new vscode.TextEdit(toHostRange(d, e.range), e.newText));
    }
    return item;
  }

  function mapLocation(hostDoc: vscode.TextDocument, loc: vscode.Location): vscode.Location {
    const hit = lookupVirtual(loc.uri);
    return hit ? new vscode.Location(hostDoc.uri, toHostRange(hit.doc, loc.range)) : loc;
  }

  function mapLink(hostDoc: vscode.TextDocument, link: vscode.LocationLink, origin: NormalizedEmbeddedDoc): vscode.LocationLink {
    const hit = lookupVirtual(link.targetUri);
    return {
      originSelectionRange: link.originSelectionRange && toHostRange(origin, link.originSelectionRange),
      targetUri: hit ? hostDoc.uri : link.targetUri,
      targetRange: hit ? toHostRange(hit.doc, link.targetRange) : link.targetRange,
      targetSelectionRange: link.targetSelectionRange && (hit ? toHostRange(hit.doc, link.targetSelectionRange) : link.targetSelectionRange),
    };
  }

  /* ---------------- 7. Middleware ---------------- */

  function wrapMiddleware(base: Middleware = {}): Middleware {
    return {
      ...base,

      provideCompletionItem: async (doc, pos, ctx, token, next) => {
        const state = await ready(doc);
        const target = state && toVirtual(state, pos);
        if (!target) {
          return base.provideCompletionItem ? base.provideCompletionItem(doc, pos, ctx, token, next) : next(doc, pos, ctx, token);
        }
        const list = await vscode.commands.executeCommand<vscode.CompletionList>(
          'vscode.executeCompletionItemProvider', target.embedded.virtualUri, target.position, ctx.triggerCharacter);
        if (!list) return null;
        return new vscode.CompletionList(list.items.map((i) => mapCompletionItem(target.embedded, i)), list.isIncomplete);
      },

      provideHover: async (doc, pos, token, next) => {
        const state = await ready(doc);
        const target = state && toVirtual(state, pos);
        if (!target) {
          return base.provideHover ? base.provideHover(doc, pos, token, next) : next(doc, pos, token);
        }
        const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
          'vscode.executeHoverProvider', target.embedded.virtualUri, target.position);
        if (!hovers || hovers.length === 0) return null;
        const range = hovers.find((h) => h.range)?.range;
        return new vscode.Hover(hovers.flatMap((h) => h.contents), range && toHostRange(target.embedded, range));
      },

      provideDefinition: async (doc, pos, token, next) => {
        const state = await ready(doc);
        const target = state && toVirtual(state, pos);
        if (!target) {
          return base.provideDefinition ? base.provideDefinition(doc, pos, token, next) : next(doc, pos, token);
        }
        const res = await vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[]>(
          'vscode.executeDefinitionProvider', target.embedded.virtualUri, target.position);
        if (!res || res.length === 0) return null;
        if ('targetUri' in res[0]) {
          return (res as vscode.LocationLink[]).map((l) => mapLink(doc, l, target.embedded));
        }
        return (res as vscode.Location[]).map((l) => mapLocation(doc, l));
      },

      provideRenameEdits: async (doc, pos, newName, token, next) => {
        const state = await ready(doc);
        const target = state && toVirtual(state, pos);
        if (!target) {
          return base.provideRenameEdits ? base.provideRenameEdits(doc, pos, newName, token, next) : next(doc, pos, newName, token);
        }
        const vEdit = await vscode.commands.executeCommand<vscode.WorkspaceEdit>(
          'vscode.executeDocumentRenameProvider', target.embedded.virtualUri, target.position, newName);
        if (!vEdit) return null;
        const hostEdit = new vscode.WorkspaceEdit();
        for (const [uri, edits] of vEdit.entries()) {
          const hit = lookupVirtual(uri);
          if (hit) {
            for (const e of edits) hostEdit.replace(doc.uri, toHostRange(hit.doc, e.range), e.newText);
          } else {
            hostEdit.set(uri, edits);
          }
        }
        return hostEdit;
      },
    };
  }

  /* ---------------- 8. Notification handling (serialized) ---------------- */

  async function handleNotification(params: EmbeddedDocumentsParams): Promise<void> {
    const hostUri = params.textDocument.uri;
    const hostDoc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === hostUri);
    if (!hostDoc) return;
    // Computed for an older version: the server will send a newer one, ignore this one.
    if (params.textDocument.version !== undefined && params.textDocument.version !== hostDoc.version) return;

    const docs: NormalizedEmbeddedDoc[] = (params.documents ?? [])
      .filter((d) => d.ranges && d.ranges.length > 0)
      .map((d, index) => {
        const r = d.ranges[0];
        return {
          virtualUri: buildVirtualUri(hostUri, d.uri || String(index), d.languageId),
          languageId: d.languageId,
          range: new vscode.Range(r.start.line, r.start.character, r.end.line, r.end.character),
        };
      });

    // Drop virtual docs that disappeared.
    const keep = new Set(docs.map((d) => d.virtualUri.toString()));
    states.get(hostUri)?.docs.filter((d) => !keep.has(d.virtualUri.toString())).forEach(dropVirtual);

    docs.forEach((d) => byVirtual.set(d.virtualUri.toString(), { hostUri, doc: d }));

    const version = hostDoc.version;
    const synced = (async () => {
      for (const d of docs) {
        await syncVirtualDocument(d.virtualUri, d.languageId, hostDoc.getText(d.range));
      }
    })();
    const state: HostState = { version, docs, synced, own: new Map() };
    states.set(hostUri, state);
    releaseWaiters(hostUri, state);

    await synced;
    for (const d of docs.filter((x) => backends[x.languageId])) {
      const key = d.virtualUri.toString();
      const found = await backends[d.languageId](key, contents.get(key) ?? '');
      state.own.set(key, found.map((f) => {
        const diag = new vscode.Diagnostic(
          new vscode.Range(f.range.start.line, f.range.start.character, f.range.end.line, f.range.end.character),
          f.message,
          f.severity === 1 ? vscode.DiagnosticSeverity.Error : f.severity === 2 ? vscode.DiagnosticSeverity.Warning
            : f.severity === 3 ? vscode.DiagnosticSeverity.Information : vscode.DiagnosticSeverity.Hint);
        diag.source = f.source ?? d.languageId;
        diag.code = f.code;
        return diag;
      }));
    }
    if (states.get(hostUri) !== state) return; // superseded by a newer notification
    if (docs.length === 0) diagnosticCollection.delete(hostDoc.uri); else republish(hostUri);
  }

  function bindClient(client: LanguageClient): void {
    let queue: Promise<void> = Promise.resolve();
    client.onNotification(options.notificationMethod, (params: EmbeddedDocumentsParams) => {
      queue = queue.then(() => handleNotification(params)).catch((e) => console.error('[embedded]', e));
    });
  }

  return { wrapMiddleware, bindClient };
}