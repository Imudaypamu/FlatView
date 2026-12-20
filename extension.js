const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const { readParquet, isParquet, describeParquet } = require('./parquet.js');
const { decodeBytes, ENCODINGS } = require('./encodings.js');
const { readJsonTable } = require('./json.js');
const ENCODING_IDS = new Set(ENCODINGS.map((e) => e[0]));

const VIEW_TYPE = 'flatTable.viewer';
const PARQUET_VIEW_TYPE = 'flatTable.parquet';
const LOG_VIEW_TYPE = 'flatTable.log';
// files that are almost always logs, including rotated ones such as app.log.1
const LOG_EXT = /\.(log|out|err|trace|stdout|stderr)(\.\d+)?$/i;
const MB = 1024 * 1024;

const EXPORT_FORMATS = { csv: 'CSV', tsv: 'TSV', json: 'JSON', jsonl: 'JSON Lines', md: 'Markdown' };

function nonce() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < 32; i++) out += chars.charAt(Math.floor(Math.random() * chars.length));
  return out;
}

const mb = (n) => (n / MB).toFixed(n >= 10 * MB ? 0 : 1);

/**
 * Reads the file for the viewer. Very large text files are cut at a line break so the editor
 * stays responsive, and very large Parquet files are refused with a clear message.
 */
async function readInput(uri, cfg, wantTail) {
  const maxText = Math.max(1024, cfg.get('maxTextFileMB', 100) * MB);
  const maxParquet = cfg.get('maxParquetFileMB', 500) * MB;
  let size;
  try { size = (await vscode.workspace.fs.stat(uri)).size; } catch (e) { size = undefined; }

  if (uri.scheme === 'file' && size !== undefined && size > maxText) {
    const fh = await fs.promises.open(uri.fsPath, 'r');
    try {
      const head = Buffer.alloc(4);
      await fh.read(head, 0, 4, 0);
      const isPq = head.toString('latin1') === 'PAR1';
      const utf16 = (head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff);
      if (isPq) {
        if (size > maxParquet) {
          throw new Error(`This Parquet file is ${mb(size)} MB, above the ${mb(maxParquet)} MB limit. Raise "flatTable.maxParquetFileMB" in Settings to open it.`);
        }
      } else if (!utf16) {
        const len = Math.floor(maxText);
        const buf = Buffer.alloc(len);
        if (wantTail) {
          // a log's newest lines are at the end, so show those and skip the half line at the start
          const { bytesRead: got } = await fh.read(buf, 0, len, Math.max(0, size - len));
          const first = buf.indexOf(0x0a);
          const from = first >= 0 && first < got - 1 ? first + 1 : 0;
          return { kind: 'text', buf: buf.subarray(from, got), size, partial: { shown: got - from, total: size, from: 'end' } };
        }
        const { bytesRead } = await fh.read(buf, 0, len, 0);
        const nl = buf.lastIndexOf(0x0a, bytesRead - 1);
        const end = nl > 0 ? nl + 1 : bytesRead; // cut at a line break, never inside a character
        return { kind: 'text', buf: buf.subarray(0, end), size, partial: { shown: end, total: size } };
      }
    } finally {
      await fh.close();
    }
  }

  const bytes = await vscode.workspace.fs.readFile(uri);
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (isParquet(buf)) {
    if (buf.length > maxParquet) {
      throw new Error(`This Parquet file is ${mb(buf.length)} MB, above the ${mb(maxParquet)} MB limit. Raise "flatTable.maxParquetFileMB" in Settings to open it.`);
    }
    return { kind: 'parquet', buf, size: buf.length };
  }
  return { kind: 'text', buf, size: buf.length, partial: null };
}

class FlatTableEditorProvider {
  constructor(context, kind) {
    this.context = context;
    this.kind = kind || 'viewer';
  }

  openCustomDocument(uri) {
    return { uri, dispose() {} };
  }

  stateKey(uri) {
    return 'flatTable.state:' + uri.toString();
  }

  async resolveCustomEditor(document, panel) {
    const mediaRoot = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    panel.webview.options = { enableScripts: true, localResourceRoots: [mediaRoot] };
    panel.webview.html = this.getHtml(panel.webview, mediaRoot);

    const disposables = [];
    const key = this.stateKey(document.uri);

    const send = async (reload) => {
      let input;
      try {
        const cfg = vscode.workspace.getConfiguration('flatTable');
        const name = path.basename(document.uri.path);
        const saved = this.context.globalState.get(key);
        // the text encoding the person chose for this file (an EBCDIC mainframe file, for example)
        const chosen = saved && saved.settings && saved.settings.encoding;
        const encoding = ENCODING_IDS.has(chosen) ? chosen : 'auto';
        const looksLog = this.kind === 'log' || LOG_EXT.test(name);
        input = await readInput(document.uri, cfg, looksLog);

        // A file called .parquet that is not valid Parquet is usually cut short (an interrupted
        // download or copy). Say so, instead of showing its raw bytes as if they were text.
        if (input.kind === 'text' && /\.(parquet|parq|pq)$/i.test(name)) {
          const err = new Error(`${name} is not a valid Parquet file: the closing "PAR1" marker is missing. It may be incomplete (an interrupted download or copy) or damaged. Its size on disk is ${input.size.toLocaleString()} bytes.`);
          panel.webview.postMessage({ type: 'error', message: err.message, details: describeParquet(input.buf, err) });
          return;
        }

        if (input.kind === 'parquet') {
          panel.webview.postMessage({ type: 'busy', text: 'Reading Parquet file\u2026' });
          await new Promise((resolve) => setImmediate(resolve)); // let the message paint first
          const t = readParquet(input.buf, { maxRows: cfg.get('parquetMaxRows', 500000) });
          panel.webview.postMessage({
            type: 'loadTable', name, size: input.size,
            headers: t.headers, types: t.types, rows: t.rows, meta: t.meta,
            rowHeight: cfg.get('rowHeight', 28), firstRowIsHeader: true, saved
          });
          return;
        }

        // JSON and JSON Lines open as a table (records flattened to parent.child columns)
        // (a file you last viewed as a log keeps opening as a log)
        const savedAsLog = !!(saved && saved.settings && saved.settings.viewMode === 'log');
        if (!looksLog && !savedAsLog && /\.(json|jsonl|ndjson)$/i.test(name) && !input.partial) {
          const t = readJsonTable(decodeBytes(input.buf, encoding), name, { maxRows: cfg.get('parquetMaxRows', 500000) });
          if (t) {
            panel.webview.postMessage({
              type: 'loadTable', name, size: input.size,
              headers: t.headers, types: t.types, rows: t.rows, meta: t.meta,
              rowHeight: cfg.get('rowHeight', 28), firstRowIsHeader: true, saved
            });
            return;
          }
        }

        panel.webview.postMessage({
          type: 'load', text: decodeBytes(input.buf, encoding), name, size: input.size, partial: input.partial,
          startMode: looksLog ? 'log' : 'text', reload: reload === true,
          firstRowIsHeader: cfg.get('firstRowIsHeader', true), rowHeight: cfg.get('rowHeight', 28), saved
        });
      } catch (err) {
        // For Parquet, also hand over a structure-only summary the person can copy into a bug report
        let details;
        if (input && input.kind === 'parquet') {
          try { details = describeParquet(input.buf, err); } catch (e) { details = undefined; }
        }
        panel.webview.postMessage({
          type: 'error',
          message: err && err.message && /limit/.test(err.message)
            ? err.message
            : `Could not read ${path.basename(document.uri.path)}: ${err && err.message}`,
          details
        });
      }
    };

    disposables.push(
      panel.webview.onDidReceiveMessage((msg) => {
        if (!msg || typeof msg.type !== 'string') return;
        if (msg.type === 'ready') send(false);
        if (msg.type === 'reload') send(true);
        if (msg.type === 'saveState') this.context.globalState.update(key, msg.state);
        if (msg.type === 'openAsText') {
          vscode.commands.executeCommand('vscode.openWith', document.uri, 'default');
        }
        if (msg.type === 'export') this.exportFile(document, panel, msg);
        if (msg.type === 'openCode' && typeof msg.content === 'string') {
          const lang = msg.language === 'python' ? 'python' : 'sql';
          vscode.workspace.openTextDocument({ content: msg.content, language: lang })
            .then((doc) => vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: false }));
        }
      })
    );

    // Reload the table when the file changes on disk
    if (document.uri.scheme === 'file') {
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(path.dirname(document.uri.fsPath), path.basename(document.uri.fsPath))
      );
      // a growing log fires many change events, so wait a moment and read once
      let timer;
      const later = () => { clearTimeout(timer); timer = setTimeout(() => send(true), 300); };
      disposables.push(watcher, watcher.onDidChange(later), watcher.onDidCreate(later), { dispose: () => clearTimeout(timer) });
    }

    panel.onDidDispose(() => disposables.forEach((d) => d.dispose()));
  }

  /**
   * Saves an export that the viewer built. The person always picks the destination, and the
   * original file can never be the target, so nothing is overwritten by accident.
   */
  async exportFile(document, panel, msg) {
    const reply = (ok, message) => panel.webview.postMessage({ type: 'exportResult', ok, message });
    try {
      if (typeof msg.content !== 'string' || !Object.prototype.hasOwnProperty.call(EXPORT_FORMATS, msg.ext)) {
        return reply(false, 'Not saved');
      }
      const base = path.basename(String(msg.baseName || 'table')).replace(/\.[^.]*$/, '').replace(/[^\w.\- ]+/g, '_') || 'table';
      const suggested = `${base}.export.${msg.ext}`;
      const defaultUri = document.uri.scheme === 'file'
        ? vscode.Uri.file(path.join(path.dirname(document.uri.fsPath), suggested))
        : vscode.Uri.joinPath(document.uri, '..', suggested);

      const target = await vscode.window.showSaveDialog({
        defaultUri, saveLabel: 'Save export', filters: { [EXPORT_FORMATS[msg.ext]]: [msg.ext] }
      });
      if (!target) return reply(false, 'Cancelled');
      if (target.toString() === document.uri.toString()) {
        vscode.window.showErrorMessage('Choose a different file name. The original file is never overwritten.');
        return reply(false, 'Pick another name');
      }
      // Excel needs a byte order mark to read accented characters in CSV/TSV correctly
      const bom = msg.ext === 'csv' || msg.ext === 'tsv' ? '\uFEFF' : '';
      await vscode.workspace.fs.writeFile(target, Buffer.from(bom + msg.content, 'utf8'));
      vscode.window.showInformationMessage(`Saved ${path.basename(target.path)}`);
      return reply(true, 'Saved');
    } catch (err) {
      vscode.window.showErrorMessage(`Could not save the export: ${err.message}`);
      return reply(false, 'Could not save');
    }
  }

  // Note on the policy below: the table positions rows and colors cells with inline style
  // attributes, so style-src must allow 'unsafe-inline'. Without it every row collapses to
  // the same position. Scripts stay locked to a per-load nonce.
  getHtml(webview, mediaRoot) {
    const js = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'viewer.js'));
    const core = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'core.js'));
    const logs = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'logs.js'));
    const quality = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'quality.js'));
    const css = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'viewer.css'));
    const n = nonce();
    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy"
        content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${n}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link href="${css}" rel="stylesheet" />
  <title>Flat Table Viewer</title>
</head>
<body>
  <div id="app">
    <header class="bar">
      <div class="search">
        <input id="q" type="search" placeholder="Filter rows" aria-label="Filter rows" spellcheck="false" title="Searches the columns that are shown" />
        <button id="qCase" class="tog" aria-pressed="false" title="Match case">Aa</button>
        <button id="qRegex" class="tog" aria-pressed="false" title="Use a regular expression">.*</button>
      </div>
 <select id="viewAs" class="viewas" aria-label="View this file as" title="Show this file as a table or as a log">
        <option value="text">Table</option>
        <option value="log">Log</option>
      </select>
      <input id="goto" class="input goto" type="number" min="1" placeholder="Go to row" aria-label="Go to row" title="Go to a row number (Ctrl+G)" />
      <nav class="tabs" role="tablist" aria-label="Tools">
        <button class="tab" role="tab" data-panel="source" aria-selected="false">Source</button>
        <button class="tab" role="tab" data-panel="info" aria-selected="false" hidden>File info</button>
        <button class="tab" role="tab" data-panel="insights" aria-selected="false" hidden>Insights</button>
        <button class="tab" role="tab" data-panel="patterns" aria-selected="false" hidden>Patterns</button>
        <button class="tab" role="tab" data-panel="columns" aria-selected="false">Columns</button>
        <button class="tab" role="tab" data-panel="filter" aria-selected="false">Filter</button>
        <button class="tab" role="tab" data-panel="look" aria-selected="false">Colors</button>
        <button class="tab" role="tab" data-panel="mark" aria-selected="false">Mark</button>
        <button class="tab" role="tab" data-panel="rules" aria-selected="false">Rules</button>
        <button class="tab" role="tab" data-panel="profile" aria-selected="false">Profile</button>
        <button class="tab" role="tab" data-panel="quality" aria-selected="false">Quality</button>
        <button class="tab" role="tab" data-panel="code" aria-selected="false">Code</button>
        <button class="tab" role="tab" data-panel="export" aria-selected="false">Export</button>
      </nav>
      <button id="chip" class="chip" hidden></button>
      <span class="spacer"></span>
      <button id="detailBtn" class="tog" aria-pressed="false" title="Show the whole row next to the table (Enter)">Row details</button>
      <button id="resetView" title="Clear filters, sorting and column changes">Reset view</button>
      <button id="copy" title="Copy the rows and columns you see as tab-separated text">Copy rows</button>
      <button id="text" title="Open this file in the text editor">Open as text</button>
    </header>

    <div id="logbar" class="logbar" hidden>
      <div id="lvChips" class="lvchips" role="group" aria-label="Show or hide levels"></div>
      <div class="navbtns">
        <button id="prevErr" title="Previous error (Shift+F8)">▲ Error</button>
        <button id="nextErr" title="Next error (F8)">▼ Error</button>
        <button id="nextWarn" title="Next warning or error (Alt+F8)">▼ Warning</button>
      </div>
      <label class="field" title="Show this many entries around each match, dimmed, like grep -C">Context
        <select id="logCtx">
          <option value="0">none</option>
          <option value="2">2 entries</option>
          <option value="5">5 entries</option>
          <option value="10">10 entries</option>
        </select>
      </label>
      <span id="logChips" class="logchips"></span>
      <span class="spacer"></span>
      <button id="logTop" title="Go to the first entry (Ctrl+Home)">Top</button>
      <button id="logEnd" title="Go to the last entry (Ctrl+End)">End</button>
      <label class="check" title="Scroll to new entries as the file grows"><input type="checkbox" id="follow" /> Follow</label>
      <button id="reload" title="Read the file again">Reload</button>
    </div>
    <div id="timeline" class="timeline" hidden>
      <div class="tlbars" role="group" aria-label="Entries over time"></div>
      <div class="tlaxis"></div>
    </div>

    <section id="drawer" hidden>
      <div class="panel" data-panel="source" hidden>
        <label class="ctl">Delimiter
          <select id="delim">
            <option value="auto">Auto-detect</option>
            <option value="comma">Comma ,</option>
            <option value="tab">Tab</option>
            <option value="pipe">Pipe |</option>
            <option value="semicolon">Semicolon ;</option>
            <option value="space">Space</option>
            <option value="custom">Custom text\u2026</option>
            <option value="fixed">Fixed width (columns found automatically)</option>
            <option value="fixedlayout">Fixed width (layout you edit)</option>
            <option value="spaces">2 or more spaces</option>
          </select>
        </label>
        <label class="ctl" id="customWrap" hidden>Delimiter text
          <input id="custom" class="input narrow" type="text" placeholder="~   ||   ^   \\t" spellcheck="false" />
        </label>
        <label class="ctl" id="quoteWrap">Quote character
          <input id="quote" class="input tiny" type="text" maxlength="1" placeholder="none" spellcheck="false" />
        </label>
        <label class="check" id="collapseWrap"><input type="checkbox" id="collapse" /> Merge repeated delimiters</label>
        <label class="ctl">Header rows
          <select id="headerRows">
            <option value="0">None (all rows are data)</option>
            <option value="1">1 row</option>
            <option value="2">2 rows</option>
            <option value="3">3 rows</option>
            <option value="4">4 rows</option>
          </select>
        </label>
        <label class="ctl">Text encoding
          <select id="encoding" title="How the bytes of the file are read as text. Choose EBCDIC for mainframe files.">${ENCODINGS.map((e) => `<option value="${e[0]}">${e[1]}</option>`).join('')}</select>
        </label>
        <label class="ctl">Skip lines at the top
          <input id="skipLines" class="input tiny" type="number" min="0" max="1000" value="0" />
        </label>
        <label class="check" id="fillWrap" hidden><input type="checkbox" id="fillHeader" /> Repeat group names across empty header cells</label>
        <p class="hint" id="srcHint">Type any delimiter, even several characters. Use \\t for a tab and \\s for a space. If your file has a title above the header, skip those lines; if it has two header rows, choose 2.</p>

        <div id="layoutWrap" class="layout" hidden>
          <h4>Fixed-width layout</h4>
          <div class="laybar">
            <button id="layDetect" title="Guess the columns from the gaps between them. Works when columns are separated by spaces.">Detect columns</button>
            <button id="layAdd">Add column</button>
            <button id="layClear">Clear</button>
            <button id="layCopy" title="Copy the layout as text to keep or share">Copy layout</button>
            <button id="layPasteBtn" title="Paste a layout from a spreadsheet, a spec, a COBOL copybook or Informatica (SUBSTR expressions, a mapping or source XML export, or the Designer column grid)">Paste layout\u2026</button>
            <label class="ctl small">Record length <input id="layRecLen" class="input tiny" type="number" min="0" placeholder="0" title="Set this when the file has no line breaks, so every record is the same number of characters" /></label>
            <label class="ctl small">Skip last lines <input id="laySkipEnd" class="input tiny" type="number" min="0" value="0" title="Trailer lines at the end of the file" /></label>
            <label class="check"><input type="checkbox" id="layTrim" /> Trim spaces</label>
          </div>
          <div id="layPaste" class="laypaste" hidden>
            <textarea id="layPasteText" rows="6" spellcheck="false" placeholder="NAME, 20&#10;CITY, 14&#10;BALANCE, 53, 11, 2&#10;&#10;or a COBOL copybook:&#10;05 CUST-ID PIC 9(8).&#10;&#10;or Informatica expressions:&#10;O_CUST_ID = SUBSTR(IN_REC, 1, 10)"></textarea>
            <div class="laybar">
              <label class="ctl small">With two numbers <select id="layPasteMode"><option value="length">they are start and length</option><option value="end">they are start and end</option></select></label>
              <button id="layPasteApply" class="primary">Use this layout</button>
              <button id="layPasteCancel">Cancel</button>
            </div>
            <p class="hint">One column per line: <b>name, length</b> (columns follow each other), <b>name, start, length</b>, or <b>name, 1-10</b>. A third number is the implied decimals. Tabs from a spreadsheet work too. COBOL copybooks are read from their PIC clauses. <b>Informatica</b>: paste expression ports (<b>SUBSTR(IN_REC, 11, 30)</b>, with <b>/ 100</b> read as 2 implied decimals), a PowerCenter mapping or source XML export, or the column grid copied from the Designer (Physical Offset and Physical Length).</p>
          </div>
          <div class="laybar">
            <label class="ctl small">Or give just the lengths <input id="layLengths" class="input" type="text" placeholder="8, 20, 14, 2, 8, 11" spellcheck="false" /></label>
            <button id="layLengthsApply">Set columns from lengths</button>
          </div>
          <div class="laygrid">
            <div class="laymain">
              <div class="rulerwrap"><div id="ruler" class="ruler" aria-label="The first lines of the file with the columns marked"></div></div>
              <p class="hint">Click between two characters to start a new column there. Click the first character of a column to join it to the one before. Header rows and Skip lines at the top above apply to the lines of the file before they are cut into columns.</p>
            </div>
            <div class="laytablewrap">
              <table id="layTable" class="laytable">
                <thead><tr><th>#</th><th>Name</th><th>Start</th><th>Length</th><th>End</th><th title="Digits after an implied decimal point, as in COBOL PIC 9(6)V99">Decimals</th><th></th></tr></thead>
                <tbody></tbody>
              </table>
            </div>
          </div>
          <div id="layChecks" class="laychecks" aria-live="polite"></div>
        </div>
      </div>

      <div class="panel" data-panel="info" hidden>
        <div id="infoBody" class="infobody"></div>
      </div>

      <div class="panel" data-panel="insights" hidden>
        <div class="insctl">
          <label class="ctl">Log format <select id="logFormat"></select></label>
          <label class="check"><input type="checkbox" id="inferLevels" /> Guess levels from the message text when the log has none</label>
        </div>
        <div id="insBody" class="insbody"></div>
        <div class="lvlrules">
          <h4>Level rules</h4>
          <div class="ruleform">
            <label class="ctl">When the message <input id="lvlRuleText" class="input" type="text" placeholder="text to look for" spellcheck="false" /></label>
            <label class="check"><input type="checkbox" id="lvlRuleRegex" /> regex</label>
            <label class="ctl">Make it
              <select id="lvlRuleLevel"><option>FATAL</option><option selected>ERROR</option><option>WARN</option><option>INFO</option><option>DEBUG</option></select>
            </label>
            <button id="lvlRuleAdd" class="primary">Add rule</button>
          </div>
          <div id="lvlRuleList" class="rules"></div>
        </div>
      </div>

      <div class="panel" data-panel="patterns" hidden>
        <label class="ctl">Show
          <select id="patScope"><option value="issues">Warnings and errors</option><option value="all">All messages</option></select>
        </label>
        <div id="patBody" class="patbody"></div>
      </div>

      <div class="panel" data-panel="columns" hidden>
        <div class="colbar">
          <input id="colFind" class="input" type="search" placeholder="Find a column" aria-label="Find a column" spellcheck="false" />
          <button id="colShowAll">Show all</button>
          <button id="colHideAll">Hide all</button>
          <button id="colInvert">Invert</button>
          <button id="colReset" title="Show every column again and clear pins, masks and the new order">Reset columns</button>
          <span id="colCount" class="muted"></span>
        </div>
        <div id="colList" class="collist"></div>
        <p class="hint">Tick the columns you want to see. Pin keeps a column in view while you scroll sideways. Mask hides a column's values everywhere, including copy and export. You can also right-click a column header.</p>
      </div>

      <div class="panel" data-panel="filter" hidden>
        <div class="ruleform">
          <label class="ctl">Column <select id="fCol"></select></label>
          <label class="ctl">Condition <select id="fOp"></select></label>
          <label class="ctl">Value <input id="fVal" class="input" type="text" spellcheck="false" /></label>
          <button id="fAdd" class="primary">Add filter</button>
          <label class="ctl">Combine
            <select id="fMode"><option value="and">All must match</option><option value="or">Any can match</option></select>
          </label>
          <button id="fClear">Clear filters</button>
        </div>
        <div id="fList" class="rules"></div>
      </div>

      <div class="panel" data-panel="look" hidden>
        <div class="ctl">Color theme
          <div id="themes" class="themes"></div>
        </div>
        <label class="ctl">Numbers
          <select id="numMode">
            <option value="plain">Plain</option>
            <option value="bars">Data bars</option>
            <option value="heat">Heat map</option>
          </select>
        </label>
        <label class="check"><input type="checkbox" id="typeColors" /> Color values by type (negatives red, yes/no green and red)</label>
        <label class="check"><input type="checkbox" id="thousands" /> Thousands separators in number columns</label>
      </div>

      <div class="panel" data-panel="mark" hidden>
        <div class="ctl">Mark
          <div id="modeSeg" class="seg">
            <button data-mode="cell" aria-pressed="true">Cells</button>
            <button data-mode="row" aria-pressed="false">Rows</button>
            <button data-mode="col" aria-pressed="false">Columns</button>
          </div>
        </div>
        <div class="ctl">Color
          <div id="palette" class="palette"></div>
        </div>
        <div class="ctl">Bulk
          <div class="seg">
            <button id="markSel" title="Colors every cell in the current selection (shift+click or shift+arrows to select a block)">Mark selected cells</button>
            <button id="markMatches" title="Marks every cell that contains the text in the filter box">Mark cells matching the filter</button>
            <button id="clearMarks">Clear all marks</button>
          </div>
        </div>
        <p class="hint">Pick a color, then click cells, row numbers or column headers. Click a marked item again to remove it. Marks are remembered for this file.</p>
      </div>

      <div class="panel" data-panel="rules" hidden>
        <div class="ruleform">
          <label class="ctl">Column <select id="ruleCol"></select></label>
          <label class="ctl">Condition <select id="ruleOp"></select></label>
          <label class="ctl">Value <input id="ruleVal" class="input" type="text" spellcheck="false" /></label>
          <label class="ctl">Color <input id="ruleColor" class="colorpick" type="color" value="#ff9800" /></label>
          <label class="ctl">Color the
            <select id="ruleScope"><option value="cell">cell</option><option value="row">whole row</option></select>
          </label>
          <button id="ruleAdd" class="primary">Add rule</button>
        </div>
        <div id="ruleList" class="rules"></div>
      </div>

      <div class="panel" data-panel="profile" hidden>
        <label class="ctl">Column <select id="profCol"></select></label>
        <label class="ctl">Rows
          <select id="profScope">
            <option value="view">The rows in the table now</option>
            <option value="all">All rows</option>
          </select>
        </label>
        <div id="profBody" class="profbody"></div>
      </div>

      <div class="panel" data-panel="quality" hidden>
        <div class="qhead">
          <div id="qScore" class="qscore" title="100 means no problems found"></div>
          <div class="hint">Checks every column for empty or constant values, duplicate keys, stray text in number columns, placeholders such as <b>NULL</b> or <b>N/A</b>, extra spaces, outliers, mixed case, odd dates and personal data, plus duplicate rows, column names and Parquet layout. Click a column problem to open its profile.</div>
          <button id="qRun" title="Check again, for example after changing column types">Check again</button>
        </div>
        <div id="qBody" class="qbody"></div>
      </div>

      <div class="panel" data-panel="code" hidden>
        <label class="ctl">Generate <select id="codeKind"></select></label>
        <label class="ctl">Table <input id="codeTable" class="input" type="text" spellcheck="false" placeholder="from the file name" /></label>
        <label class="ctl">Location <input id="codeLoc" class="input wide" type="text" spellcheck="false" placeholder="s3://bucket/path/" /></label>
        <button id="codeCopy">Copy</button>
        <button id="codeOpen" title="Open the code in a new editor tab">Open in editor</button>
        <pre id="codeOut" class="codeout" tabindex="0"></pre>
      </div>

      <div class="panel" data-panel="export" hidden>
        <label class="ctl">Format
          <select id="expFormat">
            <option value="csv">CSV</option>
            <option value="tsv">TSV</option>
            <option value="json">JSON (list of objects)</option>
            <option value="jsonl">JSON Lines</option>
            <option value="md">Markdown table</option>
          </select>
        </label>
        <label class="ctl">Rows
          <select id="expRows">
            <option value="view">The rows in the table now (filtered and sorted)</option>
            <option value="all">All rows</option>
          </select>
        </label>
        <label class="ctl">Columns
          <select id="expCols">
            <option value="shown">The columns that are shown</option>
            <option value="all">All columns</option>
          </select>
        </label>
        <label class="check" id="expProtectWrap"><input type="checkbox" id="expProtect" /> Protect against spreadsheet formulas</label>
        <button id="expSave" class="primary">Save as file\u2026</button>
        <button id="expCopy">Copy to clipboard</button>
        <p class="hint">Exports never change the original file, and saving always asks where to put the new one. Masked columns are exported as [masked]. Protecting against formulas adds an apostrophe to text that starts with = + - or @, so a spreadsheet will not run it.</p>
      </div>
    </section>

    <div id="main">
      <main id="scroller" tabindex="0" aria-label="Table">
        <div id="grid">
          <div id="head" role="row"></div>
          <div id="body"></div>
        </div>
        <div id="message" hidden></div>
      </main>
      <aside id="detail" hidden aria-label="Row details">
        <div class="dhead">
          <b id="dTitle">Row details</b>
          <span class="spacer"></span>
          <button id="dMsg" title="Copy the whole message text of this entry" hidden>Copy text</button>
          <button id="dJson" title="Copy this row as JSON">Copy JSON</button>
          <button id="dClose" aria-label="Close row details" title="Close">\u00D7</button>
        </div>
        <div id="dBody"></div>
      </aside>
    </div>

    <div class="statusrow"><footer id="status" aria-live="polite"></footer><span class="credit-foot">© 2026 Imudaypamu · <a href="https://github.com/Imudaypamu/FlatView">Source on GitHub</a></span></div>
    <div id="ctx" class="ctx" role="menu" hidden></div>
  </div>
  <script nonce="${n}" src="${core}"></script>
  <script nonce="${n}" src="${logs}"></script>
  <script nonce="${n}" src="${quality}"></script>
  <script nonce="${n}" src="${js}"></script>
</body>
</html>`;
  }
}

function resolveTarget(uri) {
  if (uri instanceof vscode.Uri) return uri;
  const editor = vscode.window.activeTextEditor;
  if (editor) return editor.document.uri;
  const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
  const input = tab && tab.input;
  if (input && input.uri) return input.uri;
  return undefined;
}

function activate(context) {
  const options = { supportsMultipleEditorsPerDocument: true, webviewOptions: { retainContextWhenHidden: true } };
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(VIEW_TYPE, new FlatTableEditorProvider(context), options),
    vscode.window.registerCustomEditorProvider(PARQUET_VIEW_TYPE, new FlatTableEditorProvider(context), options),
    vscode.window.registerCustomEditorProvider(LOG_VIEW_TYPE, new FlatTableEditorProvider(context, 'log'), options),

    vscode.commands.registerCommand('flatTable.openAsFixedWidth', async (uri) => {
      const target = resolveTarget(uri);
      if (!target) {
        vscode.window.showInformationMessage('Open a file first, then run "Open as Fixed Width".');
        return;
      }
      // start in the layout editor the first time; the person's saved choices for the file are kept
      const key = 'flatTable.state:' + target.toString();
      const cur = context.globalState.get(key) || {};
      cur.settings = Object.assign({}, cur.settings, { delimSel: 'fixedlayout' });
      await context.globalState.update(key, cur);
      return vscode.commands.executeCommand('vscode.openWith', target, VIEW_TYPE);
    }),

    vscode.commands.registerCommand('flatTable.openAsLog', (uri) => {
      const target = resolveTarget(uri);
      if (!target) {
        vscode.window.showInformationMessage('Open a file first, then run "Open as Log".');
        return;
      }
      return vscode.commands.executeCommand('vscode.openWith', target, LOG_VIEW_TYPE);
    }),

    vscode.commands.registerCommand('flatTable.openAsTable', (uri) => {
      const target = resolveTarget(uri);
      if (!target) {
        vscode.window.showInformationMessage('Open a file first, then run "Open as Table".');
        return;
      }
      return vscode.commands.executeCommand('vscode.openWith', target, VIEW_TYPE);
    }),

    vscode.commands.registerCommand('flatTable.openAsText', (uri) => {
      const target = resolveTarget(uri);
      if (target) return vscode.commands.executeCommand('vscode.openWith', target, 'default');
    })
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
