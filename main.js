const {
  Plugin,
  ItemView,
  PluginSettingTab,
  Setting,
  Modal,
  Menu,
  Notice,
  Platform,
  TFile,
  TFolder,
  MarkdownView,
  MarkdownRenderer,
  moment,
  setIcon
} = require("obsidian");
const { EditorState, RangeSetBuilder } = require("@codemirror/state");
const { Decoration, ViewPlugin } = require("@codemirror/view");

const VIEW_TYPE = "journal-flow-view";
const CODE_BLOCK_LANG = "journal-flow";
const PROTOCOL_ACTION = "journal-flow";
const UNLINKED_FILTER = "__unlinked__";
const EXPORT_PREFIX = "_journal-flow-export-";
const HISTORY_DAYS_OPTIONS = [7, 14, 30, 60, 90, 180, 365];
const LONG_PRESS_MS = 600;
const LONG_PRESS_MOVE_THRESHOLD = 10;
const RENDER_BATCH = 30;
const TIMESTAMP_PATTERN = /(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d/;
const TIMESTAMP_START_RE = new RegExp(`^${TIMESTAMP_PATTERN.source}(?=\\s|$)`);
const TIMESTAMP_LINE_RE = new RegExp(`^(?:[ \\t]*[-*+]\\s+(?:\\[[ \\sx]\\]\\s+)?)?(${TIMESTAMP_PATTERN.source})(?=\\s|$)`);
const TIME_CARD_LINE_RE = /^[ \t]*[-*+]\s+(?:\[[ \sx]\]\s+)?\d{2}:\d{2}:\d{2}(?=\s|$)/;
const LINK_RE = /(?<!!)\[\[([^\]|#]+)/g;
const TASK_LINE_RE = /^(\s*[-*+]\s+\[)([^\]\r\n])(\])/;
const HEADING_LEVELS = { H1: 1, H2: 2, H3: 3 };

const DEFAULT_SETTINGS = {
  autoIndentJournalLines: false,
  journalFlowReadonlyTimestamps: true,
  autoOpenOnStartup: false,
  mobileTimelineInSidebar: false,
  timelineReadHeading: "## Memos",
  timeBlockInsertPosition: "heading_end",
  drawerDefaultState: "full",
  limitCodeBlockHeight: false,
  timelineRecentDays: 30,
  sortOrder: "desc",
  pinnedFilters: [],
  quickFilters: [],
  archiveEnabled: false,
  archivedFilters: [],
  exportFolder: "",
  exportNameTemplate: "{{title}}-{{datetime}}",
  compactDateHeading: false,
  timeCardBorder: true
};

// ==================== 1. 解析与通用工具函数 ====================
const stripSlashes = (v) => (typeof v === "string" ? v.replace(/^\/+|\/+$/g, "") : "");
const errorMessage = (e) => (e?.message ? e.message : String(e));
const filterLabel = (v) => (!v ? "全部" : v === UNLINKED_FILTER ? "无链接" : v);
const setTaskLineChecked = (line, checked) => line.replace(TASK_LINE_RE, (_f, pre, _st, suf) => `${pre}${checked ? "x" : " "}${suf}`);
const escapeMarkdownLinkText = (text) => String(text).replace(/[\[\]\\]/g, "\\$&");
const escapeMarkdownLinkUrl = (url) => String(url).replace(/[()]/g, (ch) => (ch === "(" ? "%28" : "%29"));
const splitLines = (text) => String(text || "").replace(/\r\n?/g, "\n").split("\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nextFrame = () => new Promise((r) => requestAnimationFrame(r));

function reportError(prefix, error, noticePrefix) {
  console.error(`[journal-flow] ${prefix}`, error);
  if (noticePrefix !== null) new Notice(`${noticePrefix || prefix}：${errorMessage(error)}`);
}

function normalizeTimelineContinuation(line) {
  const indent = line.match(/^[ \t]*/)?.[0] || "";
  if (!indent) return line;
  let col = 0;
  for (const ch of indent) col += ch === "\t" ? 4 - (col % 4) : 1;
  return col < 4 ? line : " ".repeat(col - 4) + line.slice(indent.length);
}

function parseTimelineBlocks(content) {
  const lines = splitLines(content);
  const blocks = [];
  let current = null;
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^\s*-\s*(\d{2}:\d{2}:\d{2})(.*)$/);
    if (match) {
      if (current) blocks.push(current);
      current = { time: match[1], text: (match[2] || "").replace(/^\s+/, ""), line: i, endLine: i, endCh: lines[i].length };
      continue;
    }
    if (!current) continue;
    current.text += "\n" + normalizeTimelineContinuation(lines[i]);
    current.endLine = i;
    current.endCh = lines[i].length;
  }
  if (current) blocks.push(current);
  return blocks;
}

function normalizeTimeInput(value) {
  const digits = String(value || "").replace(/\D/g, "").padEnd(6, "0").slice(0, 6);
  return `${digits.slice(0, 2)}:${digits.slice(2, 4)}:${digits.slice(4, 6)}`;
}

const dateTimeKey = (date, time) => date.replace(/-/g, "") + normalizeTimeInput(time).replace(/:/g, "");

function parseBlockDateTime(value) {
  const match = String(value || "").trim().match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})$/);
  if (!match || !moment(`${match[1]} ${match[2]}`, "YYYY-MM-DD HH:mm:ss", true).isValid()) return null;
  return { date: match[1], time: match[2] };
}

function buildFilterMarkdownLink(filter) {
  const target = filter || "";
  const query = target ? `?filter=${encodeURIComponent(target)}` : "";
  return `[${escapeMarkdownLinkText(filterLabel(target))}](${escapeMarkdownLinkUrl(`obsidian://${PROTOCOL_ACTION}${query}`)})`;
}

function scrollLeafToLine(targetLeaf, line) {
  const mode = targetLeaf?.view?.previewMode || targetLeaf?.view?.currentMode;
  try {
    if (typeof mode?.applyScroll === "function") mode.applyScroll(line);
    else targetLeaf.setEphemeralState({ line });
  } catch {
    targetLeaf.setEphemeralState({ line });
  }
}

function parseConfiguredHeading(configuredHeading) {
  const match = String(configuredHeading || "").trim().match(/^(#{1,6})[ \t]+(.+?)\s*$/);
  if (!match) return null;
  const title = match[2].replace(/[ \t]+#+[ \t]*$/, "").trim();
  return title ? { level: match[1].length, title } : null;
}

function scanHeadingSections(lines, configuredHeading) {
  const target = parseConfiguredHeading(configuredHeading);
  if (!target) return { target: null, sections: [], firstSection: null };

  let startLine = 0;
  if ((lines[0] || "").replace(/^\uFEFF/, "").trim() === "---") {
    const closing = lines.findIndex((line, i) => i > 0 && /^(?:---|\.\.\.)[ \t]*$/.test(line.trim()));
    if (closing < 0) return { target, sections: [], firstSection: null };
    startLine = closing + 1;
  }

  let fenceChar = "";
  let fenceLen = 0;
  const sections = [];
  let active = null;

  for (let i = startLine; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fenceChar) {
      if (fence && fence[1][0] === fenceChar && fence[1].length >= fenceLen) fenceChar = fenceLen = 0;
      continue;
    }
    if (fence) {
      fenceChar = fence[1][0];
      fenceLen = fence[1].length;
      continue;
    }
    const h = line.match(/^ {0,3}(#{1,6})[ \t]+(.+?)\s*$/);
    if (!h) continue;
    const level = h[1].length;
    const title = h[2].replace(/[ \t]+#+[ \t]*$/, "").trim();
    if (active && level <= active.level) {
      active.endLine = i;
      active = null;
    }
    if (level === target.level && title === target.title) {
      active = { level, headingLine: i, endLine: lines.length };
      sections.push(active);
    }
  }
  return { target, sections, firstSection: sections[0] || null };
}

const findConfiguredHeadingSection = (lines, configuredHeading) =>
  scanHeadingSections(lines, configuredHeading).firstSection;

const isLineInConfiguredHeadingSection = (lines, lineIndex, configuredHeading) => {
  if (lineIndex < 0 || lineIndex >= lines.length) return false;
  const sec = findConfiguredHeadingSection(lines, configuredHeading);
  return !!sec && lineIndex > sec.headingLine && lineIndex < sec.endLine;
};

function bindLongPress(element, onLongPress, options = {}) {
  let timer = null, startX = 0, startY = 0, curX = 0, curY = 0;
  const clearTimer = () => { if (timer) { clearTimeout(timer); timer = null; } };
  element.addEventListener("pointerdown", (e) => {
    options.onAnyPointerDown?.(e);
    if (e.button !== 0 || e.isPrimary === false || options.shouldStart && !options.shouldStart(e)) return;
    clearTimer();
    startX = curX = e.clientX;
    startY = curY = e.clientY;
    options.onPointerDown?.(e);
    timer = setTimeout(() => {
      timer = null;
      if (!options.isActive || options.isActive()) onLongPress({ clientX: curX, clientY: curY });
    }, LONG_PRESS_MS);
  });
  element.addEventListener("pointermove", (e) => {
    curX = e.clientX;
    curY = e.clientY;
    if (timer && (Math.abs(curX - startX) > LONG_PRESS_MOVE_THRESHOLD || Math.abs(curY - startY) > LONG_PRESS_MOVE_THRESHOLD)) {
      clearTimer();
    }
  });
  const onEnd = (e) => { clearTimer(); options.onEnd?.(e); };
  for (const evt of ["pointerup", "pointercancel", "pointerleave"]) element.addEventListener(evt, onEnd);
}

function bindLongPressAction(element, onClick, onLongPress) {
  let resetTimer = null, longPressFired = false;
  const clearReset = () => { if (resetTimer) { clearTimeout(resetTimer); resetTimer = null; } };
  const invoke = (fn, e) => {
    try { fn(e)?.catch?.((err) => reportError("toolbar action failed", err, "操作失败")); }
    catch (err) { reportError("toolbar action failed", err, "操作失败"); }
  };
  bindLongPress(element, () => { longPressFired = true; invoke(onLongPress); }, {
    onPointerDown: () => { clearReset(); longPressFired = false; },
    onEnd: () => {
      if (longPressFired && !resetTimer) {
        resetTimer = setTimeout(() => { longPressFired = resetTimer = null; }, 1000);
      }
    }
  });
  element.addEventListener("contextmenu", (e) => e.preventDefault());
  element.addEventListener("click", (e) => {
    if (longPressFired) {
      e.preventDefault();
      e.stopImmediatePropagation();
      longPressFired = false;
      clearReset();
      return;
    }
    invoke(onClick, e);
  });
}

// ==================== 2. 编辑器高亮、只读保护、自动缩进 ====================
function createTimestampProtection(plugin) {
  const mark = Decoration.mark({ class: "journal-flow-timestamp", inclusiveStart: false, inclusiveEnd: false });

  const getRanges = (doc) => {
    const lineOffsets = [];
    let cursor = 0;
    while (cursor <= doc.length) {
      const nl = doc.indexOf("\n", cursor);
      if (nl === -1) { lineOffsets.push({ start: cursor, end: doc.length, eolLen: 0 }); break; }
      const hasCr = nl > cursor && doc[nl - 1] === "\r";
      lineOffsets.push({ start: cursor, end: hasCr ? nl - 1 : nl, eolLen: hasCr ? 2 : 1 });
      cursor = nl + 1;
    }
    const lines = lineOffsets.map((o) => doc.slice(o.start, o.end));
    const section = findConfiguredHeadingSection(lines, plugin.settings.timelineReadHeading);
    if (!section) return [];
    const ranges = [];
    for (let i = section.headingLine + 1; i < section.endLine; i++) {
      const match = TIMESTAMP_LINE_RE.exec(lines[i]);
      if (!match) continue;
      const lineFrom = lineOffsets[i].start;
      const prefixLen = match[0].length - match[1].length;
      const from = lineFrom + prefixLen;
      const to = from + match[1].length;
      const isTimeCard = prefixLen > 0;
      let blockEndLine = i;
      if (isTimeCard) {
        for (let j = i + 1; j < lines.length; j++) {
          if (TIME_CARD_LINE_RE.test(lines[j]) || !/^(?:[ \t]{4}|\t)/.test(lines[j])) break;
          blockEndLine = j;
        }
      }
      const endOff = lineOffsets[blockEndLine];
      ranges.push({ from, to, lineIndex: i, lineFrom, blockEnd: Math.min(endOff.end + endOff.eolLen, doc.length), isTimeCard });
    }
    return ranges;
  };

  const buildDecorations = (doc) => {
    const builder = new RangeSetBuilder();
    for (const { from, to } of getRanges(doc)) builder.add(from, to, mark);
    return builder.finish();
  };

  const decorationPlugin = ViewPlugin.fromClass(
    class {
      constructor(view) { this.decorations = buildDecorations(view.state.doc.toString()); }
      update(u) { if (u.docChanged) this.decorations = buildDecorations(u.state.doc.toString()); }
    },
    { decorations: (p) => p.decorations }
  );

  const overlapsRange = (fromA, toA, rFrom, rTo) =>
    fromA === toA ? fromA > rFrom && fromA < rTo : fromA < rTo && toA > rFrom;

  const readonlyFilter = EditorState.transactionFilter.of((tr) => {
    if (!plugin.settings.journalFlowReadonlyTimestamps || !tr.docChanged || plugin._allowTimestampMutation > 0) return tr;
    const activeFile = plugin.app.workspace.getActiveFile();
    if (!activeFile || !plugin.isInJournalFolder(activeFile.path)) return tr;
    const ranges = getRanges(tr.startState.doc.toString());
    if (!ranges.length) return tr;

    const deletedBlocks = new Set();
    tr.changes.iterChanges((fromA, toA, _fb, _tb, inserted) => {
      if (inserted.length > 0) return;
      for (const ts of ranges) {
        if (ts.isTimeCard && fromA <= ts.lineFrom && toA >= ts.blockEnd) deletedBlocks.add(ts.lineIndex);
      }
    });

    let violated = false;
    tr.changes.iterChanges((fromA, toA, _fb, _tb, inserted) => {
      if (violated || (fromA === toA && inserted.length === 0)) return;
      for (const ts of ranges) {
        if (!(ts.isTimeCard && deletedBlocks.has(ts.lineIndex)) && overlapsRange(fromA, toA, ts.from, ts.to)) {
          violated = true;
          break;
        }
      }
    });

    if (!violated) return tr;
    const notice = new Notice("日记中的时间戳不可编辑（如需移除请整块删除时间卡片）");
    notice.noticeEl.classList.add("journal-flow-timestamp-notice");
    return [];
  });

  return [decorationPlugin, readonlyFilter];
}

function highlightTimestampsInReadingView(element) {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const nodes = [];
  for (let n; (n = walker.nextNode()); ) nodes.push(n);
  for (const textNode of nodes) {
    const text = textNode.textContent || "";
    const match = TIMESTAMP_START_RE.exec(text);
    const parent = textNode.parentElement;
    if (!match || !parent || parent.closest("a, code, .journal-flow-timestamp")) continue;
    const span = document.createElement("span");
    span.className = "journal-flow-timestamp";
    span.textContent = match[0];
    parent.insertBefore(span, textNode);
    if (match[0].length < text.length) parent.insertBefore(document.createTextNode(text.slice(match[0].length)), textNode);
    textNode.remove();
  }
}

const isMobileJournalPlatform = () => !!(Platform?.isIosApp || Platform?.isAndroidApp || Platform?.isMobile);

function getAutoIndentContinuation(line) {
  const match = line.match(/^([ \t]*)([-*+]|\d+[.)])([ \t]+)(?:\[([^\]\r\n])\][ \t]*)?/);
  if (!match) return "    ";
  const [, indent, marker, spacing, taskStatus] = match;
  const nextMarker = /^\d+[.)]$/.test(marker)
    ? `${Number(marker.slice(0, -1)) + 1}${marker.slice(-1)}`
    : marker;
  return `${indent}${nextMarker}${spacing}${taskStatus === undefined ? "" : "[ ] "}`;
}

function indentQuickCaptureBody(content) {
  const parts = String(content || "").split(/(\r\n|\r|\n)/);
  let insideTimeBlock = false, hasTimeBlock = false, changed = false;
  for (let i = 0; i < parts.length; i += 2) {
    if (TIME_CARD_LINE_RE.test(parts[i])) { insideTimeBlock = hasTimeBlock = true; continue; }
    if (insideTimeBlock && !/^[ \t]/.test(parts[i])) { parts[i] = `    ${parts[i]}`; changed = true; }
  }
  while (hasTimeBlock && parts.length > 1 && /^[ \t]*$/.test(parts[parts.length - 1])) {
    parts.splice(parts.length - 2, 2);
    changed = true;
  }
  return changed ? parts.join("") : content;
}

function getJournalEditorForEvent(plugin, event) {
  const target = event?.target;
  if (!(target instanceof HTMLElement)) return null;
  const editorDom = target.closest?.(".cm-editor");
  if (!editorDom) return null;

  const isMatch = (view) => {
    if (!(view instanceof MarkdownView) || !view.editor || !view.file) return false;
    if (!plugin.isInJournalFolder(view.file.path)) return false;
    const root = view.editor.cm?.dom || view.containerEl;
    return !!(root && (root.contains(editorDom) || editorDom.contains(root)));
  };

  const active = plugin.app.workspace.getActiveViewOfType(MarkdownView);
  if (isMatch(active)) return active.editor;
  let matched = null;
  plugin.app.workspace.iterateAllLeaves((leaf) => { if (!matched && isMatch(leaf?.view)) matched = leaf.view.editor; });
  return matched;
}

function getEditorLines(editor) {
  return Array.from({ length: editor.lineCount() }, (_v, i) => editor.getLine(i) || "");
}

function applyJournalEnterIndent(plugin, event) {
  if (!plugin.settings.autoIndentJournalLines || event.defaultPrevented) return;
  if (event.isComposing && event.type === "keydown") return;
  if (Date.now() < (plugin._autoIndentGuardUntil || 0)) return;
  if (document.querySelector(".prompt, .modal-container, .cm-tooltip-autocomplete, .suggestion-container")?.getClientRects().length) return;

  const editor = getJournalEditorForEvent(plugin, event);
  if (!editor) return;
  const cursor = editor.getCursor("from");
  if (!isLineInConfiguredHeadingSection(getEditorLines(editor), cursor.line, plugin.settings.timelineReadHeading)) return;

  const line = editor.getLine(cursor.line) || "";
  const insertText = TIMESTAMP_LINE_RE.test(line) ? "\n    " : `\n${getAutoIndentContinuation(line)}`;
  plugin._autoIndentGuardUntil = Date.now() + (isMobileJournalPlatform() ? 140 : 80);
  event.preventDefault();
  event.stopPropagation();
  plugin.runWithAllowedTimestampMutation(() => editor.replaceSelection(insertText));
}

function handleAutoIndentPaste(plugin, event) {
  if (!plugin.settings.autoIndentJournalLines || event.defaultPrevented) return;
  const editor = getJournalEditorForEvent(plugin, event);
  if (!editor) return;
  const cursor = editor.getCursor("from");
  if (!isLineInConfiguredHeadingSection(getEditorLines(editor), cursor.line, plugin.settings.timelineReadHeading)) return;
  const text = event.clipboardData?.getData("text/plain") || event.clipboardData?.getData("text") || "";
  if (!text || !/[\r\n]/.test(text)) return;
  event.preventDefault();
  event.stopPropagation();
  const indented = text.split(/\r\n|\r|\n/).map((line, i) => (i === 0 ? line : `    ${line}`)).join("\n");
  plugin.runWithAllowedTimestampMutation(() => editor.replaceSelection(indented));
}

// ==================== 3. 弹窗组件 ====================
class TimeRangeFilterModal extends Modal {
  constructor(app, currentRange, onApply) {
    super(app);
    this.currentRange = currentRange;
    this.onApply = onApply;
  }
  onOpen() {
    this.titleEl.setText("按年月日时分秒筛选");
    this.contentEl.createDiv({ cls: "journal-timeline-hint", text: "选择起止日期；时间留空时不限制时分秒，填写时间时精确到秒。" });
    const fields = this.contentEl.createDiv({ cls: "journal-time-range-fields" });
    const makeField = (label, dateVal, timeVal) => {
      const f = fields.createDiv({ cls: "journal-time-range-field" });
      f.createSpan({ text: label });
      const row = f.createDiv({ cls: "journal-time-range-inputs" });
      const dateInput = row.createEl("input", { type: "date" });
      dateInput.value = dateVal || "";
      const timeInput = row.createEl("input", { type: "time" });
      timeInput.step = "1";
      timeInput.value = timeVal || "";
      return { dateInput, timeInput };
    };
    const start = makeField("开始", this.currentRange?.startDate, this.currentRange?.startTime);
    const end = makeField("结束", this.currentRange?.endDate, this.currentRange?.endTime);

    const buttons = this.contentEl.createDiv({ cls: "journal-timeline-buttons" });
    buttons.createEl("button", { text: "清除筛选" }).onclick = () => { this.onApply(null); this.close(); };
    buttons.createEl("button", { text: "取消" }).onclick = () => this.close();
    buttons.createEl("button", { text: "应用", cls: "mod-cta" }).onclick = () => {
      const startDate = start.dateInput.value;
      const endDate = end.dateInput.value;
      if (!startDate || !endDate) return new Notice("请选择开始和结束日期");
      const startTime = start.timeInput.value ? normalizeTimeInput(start.timeInput.value) : "";
      const endTime = end.timeInput.value ? normalizeTimeInput(end.timeInput.value) : "";
      if (dateTimeKey(startDate, startTime || "00:00:00") > dateTimeKey(endDate, endTime || "23:59:59")) {
        return new Notice("开始时间不能晚于结束时间");
      }
      this.onApply({ startDate, startTime, endDate, endTime });
      this.close();
    };
  }
  onClose() { this.contentEl.empty(); }
}

class ArchiveSelectModal extends Modal {
  constructor(app, plugin, onDone) {
    super(app);
    this.plugin = plugin;
    this.onDone = onDone;
    this._selected = new Set(plugin.settings.archivedFilters || []);
    this._targets = [];
    this._query = "";
  }
  onOpen() {
    this.titleEl.setText("管理归档列表");
    this.contentEl.createDiv({ cls: "journal-timeline-hint", text: "勾选的目标将从视图下拉框中隐藏（归档）。取消勾选即可恢复显示。" });
    this._targets = [...this.plugin.collectAllTargetsFromViews(), UNLINKED_FILTER];
    if (!this._targets.length) {
      this.contentEl.createEl("p", { text: "当前没有可归档的链接目标。请先打开时间轴并加载数据。" });
      this.contentEl.createDiv({ cls: "journal-timeline-buttons" }).createEl("button", { text: "关闭" }).onclick = () => this.close();
      return;
    }
    const searchInput = this.contentEl.createDiv({ cls: "journal-archive-search" }).createEl("input", { type: "text", placeholder: "搜索目标…" });
    searchInput.oninput = () => { this._query = searchInput.value || ""; this.renderList(); };
    this.listEl = this.contentEl.createDiv({ cls: "journal-archive-list" });
    const buttons = this.contentEl.createDiv({ cls: "journal-timeline-buttons" });
    buttons.createEl("button", { text: "全选" }).onclick = () => { this._targets.forEach((t) => this._selected.add(t)); this.renderList(); };
    buttons.createEl("button", { text: "全不选" }).onclick = () => { this._selected.clear(); this.renderList(); };
    buttons.createEl("button", { text: "确定", cls: "mod-cta" }).onclick = async () => {
      this.plugin._syncPinArchiveLists(this.plugin.settings.pinnedFilters, [...this._selected]);
      await this.plugin.saveSettings();
      this.plugin.refreshArchiveUI();
      new Notice("已更新归档列表");
      this.onDone?.();
      this.close();
    };
    buttons.createEl("button", { text: "取消" }).onclick = () => this.close();
    this.renderList();
  }
  renderList() {
    if (!this.listEl) return;
    this.listEl.empty();
    const q = this._query.toLowerCase();
    const visible = this._targets.filter((t) => !q || filterLabel(t).toLowerCase().includes(q));
    if (!visible.length) return void this.listEl.createDiv({ cls: "journal-archive-empty", text: "无匹配项" });
    const frag = document.createDocumentFragment();
    for (const target of visible) {
      const row = document.createElement("div");
      row.className = "journal-archive-row";
      const checkbox = Object.assign(document.createElement("input"), { type: "checkbox", checked: this._selected.has(target) });
      checkbox.onchange = () => (checkbox.checked ? this._selected.add(target) : this._selected.delete(target));
      const label = document.createElement("label");
      label.textContent = filterLabel(target);
      label.onclick = (e) => { e.preventDefault(); checkbox.checked = !checkbox.checked; checkbox.onchange(); };
      row.append(checkbox, label);
      frag.appendChild(row);
    }
    this.listEl.appendChild(frag);
  }
  onClose() { this.contentEl.empty(); }
}

class InsertFilterLinkModal extends Modal {
  constructor(app, plugin, onSubmit) {
    super(app);
    this.plugin = plugin;
    this.onSubmit = onSubmit;
    this._filter = "";
    this._query = "";
  }
  onOpen() {
    this.titleEl.setText("插入筛选链接");
    this.contentEl.createDiv({ cls: "journal-timeline-hint", text: "搜索并选择链接目标，插入的自定义链接会打开时间轴并切换到该筛选。" });
    this._targets = ["", UNLINKED_FILTER, ...this.plugin.collectAllTargetsFromViews()];
    const wrap = this.contentEl.createDiv({ cls: "journal-filter-search" });
    this.searchInputEl = wrap.createEl("input", { type: "text", placeholder: "搜索链接目标" });
    this.searchResultsEl = wrap.createDiv({ cls: "journal-filter-search-results" });
    this.searchInputEl.oninput = () => { this._query = this.searchInputEl.value || ""; this.renderSearchResults(); };
    this.searchInputEl.onkeydown = (e) => { if (e.key === "Enter") this.searchResultsEl.querySelector(".journal-filter-search-item")?.click(); };
    const buttons = this.contentEl.createDiv({ cls: "journal-timeline-buttons" });
    buttons.createEl("button", { text: "插入", cls: "mod-cta" }).onclick = () => {
      try { this.onSubmit(buildFilterMarkdownLink(this._filter)); new Notice("已插入链接"); }
      catch (err) { reportError("insert filter link failed", err, "插入失败"); }
      this.close();
    };
    buttons.createEl("button", { text: "取消" }).onclick = () => this.close();
    this.renderSearchResults();
    setTimeout(() => this.searchInputEl?.focus(), 0);
  }
  renderSearchResults() {
    if (!this.searchResultsEl) return;
    this.searchResultsEl.empty();
    const q = this._query.trim().toLowerCase();
    const visible = this._targets.filter((t) => !q || filterLabel(t).toLowerCase().includes(q));
    if (!visible.length) return void this.searchResultsEl.createDiv({ cls: "journal-filter-search-empty", text: "没有匹配的链接目标" });
    const frag = document.createDocumentFragment();
    for (const target of visible) {
      const item = document.createElement("div");
      item.className = "journal-filter-search-item" + (target === this._filter ? " is-active" : "");
      item.textContent = filterLabel(target);
      item.onclick = () => { this._filter = target; this.renderSearchResults(); };
      frag.appendChild(item);
    }
    this.searchResultsEl.appendChild(frag);
  }
  onClose() { this.contentEl.empty(); }
}

// ==================== 4. 时间轴渲染器 ====================
class TimelineRenderer {
  constructor(plugin, containerEl, options = {}) {
    this.plugin = plugin;
    this.app = plugin.app;
    this.containerEl = containerEl;
    this.options = { live: true, compact: false, ...options };
    this.lastEntries = [];
    this.filteredEntries = [];
    this.showAllHistory = false;
    this.timeRangeFilter = this.options.timeRangeFilter || null;
    this._allTargets = [];
    this._timer = null;
    this._rendering = false;
    this._pendingRefresh = false;
    this._renderToken = 0;
    this._activeViewRenders = 0;
    this._lastTargetsKey = null;
    this._pendingFilter = undefined;
    this._eventRefs = [];
    this._mounted = false;
    this._initialRenderPromise = null;
    this._searchDebounce = null;
    this._quickFilterQueries = [];
    this._dailyFolderMissing = false;
    this._selfModifyPaths = new Map();
    const def = options.drawerState ?? (options.compact ? "mini" : plugin.settings?.drawerDefaultState);
    this._drawerState = def === "mini" ? "mini" : "full";
  }

  getFilterOptionValues() {
    return this.filterEl ? Array.from(this.filterEl.options).map((o) => o.value) : [];
  }

  clearSearchInput() {
    clearTimeout(this._searchDebounce);
    this._searchDebounce = null;
    if (this.searchInputEl) this.searchInputEl.value = "";
    this.searchResultsEl?.empty();
  }

  getRecentHistoryCutoff() {
    return moment().subtract(this.plugin.settings.timelineRecentDays - 1, "days").format("YYYY-MM-DD");
  }

  getActiveSearchQuery() {
    if (!this.searchWrapEl || this.searchWrapEl.classList.contains("is-hidden")) return "";
    return (this.searchInputEl?.value || "").trim();
  }

  hasActiveFilters() {
    return !!(this.filterEl?.value || this.timeRangeFilter || this._quickFilterQueries.length || this.getActiveSearchQuery() || this.options.exclude?.length);
  }

  shouldLimitToRecent() {
    return this.plugin.settings.timelineRecentDays > 0 && !this.showAllHistory && !this.hasActiveFilters();
  }

  clearFilterConditions(resetHistory = false) {
    if (this.filterEl) this.filterEl.value = "";
    if (resetHistory) this.showAllHistory = false;
    this.timeRangeFilter = null;
    this.resetSearch();
    this.searchWrapEl?.classList.add("is-hidden");
    this.cleanupTempArchivedOptions();
  }

  refreshLayout() {
    if (!this.drawerEl) return;
    this.drawerEl.classList.add("is-sticky");
    if (this.options.compact && this.containerEl) {
      this.containerEl.classList.toggle("is-natural-scroll", !this.plugin.settings.limitCodeBlockHeight);
    }
  }

  setDrawerState(state) {
    if (state !== "full" && state !== "mini") return;
    this._drawerState = state;
    this.drawerEl?.classList.toggle("is-mini", state === "mini");
  }

  _markSelfModify(path) {
    clearTimeout(this._selfModifyPaths.get(path));
    const guard = setTimeout(() => this._selfModifyPaths.delete(path), 4000);
    this._selfModifyPaths.set(path, guard);
    return guard;
  }

  _clearSelfModify(path, guard) {
    if (guard) clearTimeout(guard);
    this._selfModifyPaths.delete(path);
  }

  scheduleRefresh() {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.render(), 400);
  }

  async mount() {
    if (this._mounted) return;
    this._mounted = true;
    this.plugin.renderers.add(this);
    this.createToolbar();
    this.setDrawerState(this._drawerState);
    this.refreshLayout();

    if (this.options.live) {
      const shouldWatch = (file) => {
        const name = file?.name || file?.path?.split("/").pop() || "";
        return !!(file?.path && this.plugin.isInJournalFolder(file.path) && !name.startsWith(EXPORT_PREFIX));
      };
      const onChange = (file) => { if (shouldWatch(file)) this.scheduleRefresh(); };
      const onModify = (file) => {
        if (!shouldWatch(file)) return;
        const timer = this._selfModifyPaths.get(file.path);
        if (timer) { clearTimeout(timer); this._selfModifyPaths.delete(file.path); return; }
        this.scheduleRefresh();
      };
      this._eventRefs.push(
        this.app.vault.on("modify", onModify),
        this.app.vault.on("create", onChange),
        this.app.vault.on("delete", onChange),
        this.app.vault.on("rename", (file, oldPath) => {
          if (this.plugin.isInJournalFolder(file.path) || this.plugin.isInJournalFolder(oldPath)) this.scheduleRefresh();
        })
      );
    }

    this._initialRenderPromise = this.render(true).catch((err) => reportError("initial render failed", err, null));
  }

  async unmount() {
    if (!this._mounted) return;
    this._mounted = false;
    this.plugin.renderers.delete(this);
    clearTimeout(this._timer);
    clearTimeout(this._searchDebounce);
    this._timer = this._searchDebounce = null;
    for (const t of this._selfModifyPaths.values()) clearTimeout(t);
    this._selfModifyPaths.clear();
    for (const ref of this._eventRefs) this.app.vault.offref(ref);
    this._eventRefs = [];
    this._pendingFilter = undefined;
    this._lastTargetsKey = null;
    this._renderToken++;
    this._drawerState = "full";
    this._allTargets = [];
  }

  createToolbar() {
    this.containerEl.empty();
    this.containerEl.addClass("journal-link-timeline-container");
    this.drawerEl = this.containerEl.createDiv({ cls: "journal-filter-drawer" });
    const toolbar = this.drawerEl.createDiv({ cls: "journal-timeline-toolbar" });

    this.filterEl = toolbar.createEl("select");
    this.filterEl.onchange = () => { this.cleanupTempArchivedOptions(); this.renderView(); };

    const addBtn = (icon, title, onClick) => {
      const btn = toolbar.createEl("button");
      setIcon(btn, icon);
      btn.title = title;
      btn.onclick = onClick;
    };
    addBtn("search", "搜索时间块文本或链接目标", () => this.toggleSearch());
    addBtn("refresh-cw", "刷新时间轴并重新读取设置", () =>
      this.plugin.reloadSettingsAndRefresh().catch((err) => reportError("manual refresh failed", err, "刷新失败"))
    );
    addBtn("calendar-plus", "插入时间卡片", () =>
      this.plugin.insertTimeBlockWithActiveFilter().catch((err) => reportError("insert from toolbar failed", err, "插入失败"))
    );
    addBtn("more-horizontal", "更多操作", (e) => this.showMoreMenu(e));
    addBtn("minimize-2", "缩小为图标", () => this.setDrawerState("mini"));

    this.statusEl = toolbar.createSpan({ cls: "journal-timeline-status" });
    this.pinnedEl = this.drawerEl.createDiv({ cls: "journal-timeline-pinned-filters is-empty" });
    this.pinnedEl.setAttribute("role", "group");
    this.pinnedEl.setAttribute("aria-label", "置顶筛选");
    this.quickFiltersEl = this.drawerEl.createDiv({ cls: "journal-timeline-quick-filters is-empty" });
    this.quickFiltersEl.setAttribute("role", "group");
    this.quickFiltersEl.setAttribute("aria-label", "快捷筛选");

    this.searchWrapEl = this.drawerEl.createDiv({ cls: "journal-filter-search is-hidden" });
    this.searchInputEl = this.searchWrapEl.createEl("input", { type: "text", placeholder: "搜索时间块文本或链接目标" });
    this.searchResultsEl = this.searchWrapEl.createDiv({ cls: "journal-filter-search-results" });
    this.searchInputEl.oninput = () => {
      clearTimeout(this._searchDebounce);
      this._searchDebounce = setTimeout(() => this.updateSearchResults(), 100);
    };

    this.drawerMiniEl = this.drawerEl.createEl("button", { cls: "journal-filter-drawer-mini" });
    this.drawerMiniEl.title = "展开筛选抽屉";
    setIcon(this.drawerMiniEl, "filter");
    this.drawerMiniEl.onclick = () => this.setDrawerState("full");

    this.listEl = this.containerEl.createDiv({ cls: "journal-timeline-content" });
  }

  extractDate(file) {
    const match = file.basename.match(/(\d{4})-(\d{2})-(\d{2})/);
    if (match) return `${match[1]}-${match[2]}-${match[3]}`;
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    const raw = fm?.date || fm?.created || fm?.day;
    if (raw instanceof Date) {
      const m = moment(raw);
      return m.isValid() ? m.format("YYYY-MM-DD") : null;
    }
    if (raw) {
      const value = String(raw).slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
    }
    return null;
  }

  parseContent(content, date, sourcePath) {
    const entries = [];
    const rawLinesAll = splitLines(content);
    for (const block of parseTimelineBlocks(content)) {
      const text = block.text.trim();
      if (!text) continue;
      const taskLineNumbers = [], taskTextIndexes = [];
      const rawLines = text.split("\n");
      let scanLine = block.line + 1;
      for (let idx = 0; idx < rawLines.length; idx++) {
        const candidate = rawLines[idx];
        if (!TASK_LINE_RE.test(candidate)) continue;
        let matchedLine = -1;
        for (let offset = 0; offset <= 2; offset++) {
          const check = block.line + idx + offset;
          if (check >= rawLinesAll.length) break;
          if (TASK_LINE_RE.test(rawLinesAll[check]) && rawLinesAll[check].trim() === candidate.trim()) { matchedLine = check; break; }
        }
        if (matchedLine === -1) {
          for (let lineNo = scanLine; lineNo <= block.endLine; lineNo++) {
            if (TASK_LINE_RE.test(rawLinesAll[lineNo]) && rawLinesAll[lineNo].trim() === candidate.trim()) {
              matchedLine = lineNo;
              scanLine = lineNo + 1;
              break;
            }
          }
        }
        if (matchedLine !== -1) { taskLineNumbers.push(matchedLine); taskTextIndexes.push(idx); }
      }
      const linkTargets = new Set();
      for (const m of text.matchAll(LINK_RE)) {
        const target = m[1].trim();
        if (target) linkTargets.add(target);
      }
      entries.push({
        date, month: date.slice(0, 7), time: block.time, text, sourcePath,
        line: block.line, endLine: block.endLine, endCh: block.endCh,
        taskLineNumbers, taskTextIndexes, linkTargets, hasLink: linkTargets.size > 0
      });
    }
    return entries;
  }

  getMarkdownFilesInFolder(folder) {
    if (!folder) return [];
    const root = this.app.vault.getAbstractFileByPath(folder);
    if (!(root instanceof TFolder)) return [];
    const files = [], stack = [root];
    while (stack.length) {
      const cur = stack.pop();
      for (const child of cur.children) {
        if (child instanceof TFolder) stack.push(child);
        else if (child instanceof TFile && child.extension.toLowerCase() === "md") files.push(child);
      }
    }
    return files;
  }

  getContentInConfiguredHeading(content) {
    const lines = splitLines(content);
    const { target, sections } = scanHeadingSections(lines, this.plugin.settings.timelineReadHeading);
    if (!target) return null;
    const keep = new Array(lines.length).fill(false);
    for (const sec of sections) {
      for (let i = sec.headingLine + 1; i < sec.endLine; i++) keep[i] = true;
    }
    return lines.map((line, i) => (keep[i] ? line : "")).join("\n");
  }

  async getFileEntries(file, force) {
    const cached = this.plugin.fileCache.get(file.path);
    if (!force && cached?.mtime === file.stat.mtime && cached?.size === file.stat.size) return cached.entries;
    let content;
    try { content = await this.app.vault.cachedRead(file); } catch { return []; }
    const date = this.extractDate(file);
    const scoped = this.getContentInConfiguredHeading(content);
    const entries = date && scoped !== null ? this.parseContent(scoped, date, file.path) : [];
    this.plugin.fileCache.set(file.path, { mtime: file.stat.mtime, size: file.stat.size, entries });
    return entries;
  }

  async collectEntries(force) {
    const customFolder = stripSlashes(this.options.folder);
    const dailyFolder = stripSlashes(this.plugin.getDailyNotesFolder());
    const folder = customFolder || dailyFolder;
    this._readFolderPath = folder;
    this._readFolderInvalid = !!folder && !(this.app.vault.getAbstractFileByPath(folder) instanceof TFolder);
    this._dailyFolderMissing = !customFolder && !dailyFolder;
    const files = (folder ? this.getMarkdownFilesInFolder(folder) : []).filter((f) => !f.name.startsWith(EXPORT_PREFIX));
    const results = [];
    let index = 0;
    await Promise.all(Array.from({ length: Math.min(8, files.length) }, async () => {
      while (index < files.length) results.push(...(await this.getFileEntries(files[index++], force)));
    }));
    return this.plugin.sortEntries(results, this.options.sort || this.plugin.settings.sortOrder);
  }

  collectLinkTargets(entries) {
    const targets = new Set();
    for (const entry of entries) entry.linkTargets?.forEach((t) => targets.add(t));
    return [...targets].sort((a, b) => a.localeCompare(b, "zh"));
  }

  updateFilterOptions(targets) {
    if (!this.filterEl) return;
    if (targets !== undefined) this._allTargets = targets;
    const list = this._allTargets;
    const pinned = this.plugin.settings.pinnedFilters || [];
    const archiveEnabled = !!this.plugin.settings.archiveEnabled;
    const archivedList = archiveEnabled ? this.plugin.settings.archivedFilters || [] : [];
    const key = `${list.join(" ")} ${pinned.join(" ")} ${archiveEnabled ? "A" + [...archivedList].sort().join(" ") : "N"}`;
    if (key === this._lastTargetsKey) return;
    this._lastTargetsKey = key;

    const current = this.filterEl.value;
    const currentTempArchived = Array.from(this.filterEl.options).find((o) => o.dataset?.tempArchived && o.value === current);
    const archivedSet = new Set(archivedList);
    const pinnedSet = new Set(pinned);
    const star = (t) => (pinnedSet.has(t) ? "★ " : "");

    this.filterEl.empty();
    this.filterEl.createEl("option", { value: "", text: "全部" });
    if (!archivedSet.has(UNLINKED_FILTER)) {
      this.filterEl.createEl("option", { value: UNLINKED_FILTER, text: `${star(UNLINKED_FILTER)}无链接` });
    }
    for (const t of list) if (!archivedSet.has(t)) this.filterEl.createEl("option", { value: t, text: `${star(t)}${t}` });
    for (const t of pinned) if (!list.includes(t) && !archivedSet.has(t)) this.filterEl.createEl("option", { value: t, text: `★ ${t}` });

    const options = this.getFilterOptionValues();
    if (current === UNLINKED_FILTER || (current && options.includes(current))) this.filterEl.value = current;
    else if (currentTempArchived && archiveEnabled && archivedSet.has(current)) {
      this.filterEl.appendChild(currentTempArchived);
      this.filterEl.value = current;
    } else this.filterEl.value = "";
  }

  renderPinnedFilters() {
    if (!this.pinnedEl) return;
    this.pinnedEl.empty();
    const pinned = this.plugin.settings.pinnedFilters || [];
    this.pinnedEl.toggleClass("is-empty", !pinned.length);
    if (!pinned.length) return;
    const icon = this.pinnedEl.createSpan({ cls: "journal-timeline-filter-icon", text: "📌" });
    icon.setAttribute("aria-hidden", "true");
    const available = new Set([...this._allTargets, UNLINKED_FILTER]);
    const current = this.filterEl?.value || "";
    for (const target of pinned) {
      const isValid = available.has(target);
      const chip = this.pinnedEl.createDiv({ cls: "journal-timeline-chip" });
      if (target === current) chip.addClass("is-active");
      if (!isValid) chip.addClass("is-invalid");
      const labelEl = chip.createSpan({ cls: "journal-timeline-chip-label", text: filterLabel(target) });
      labelEl.title = isValid ? "点击切换筛选，再次点击取消 · 长按打开对应文件" : "当前数据中无匹配结果";
      bindLongPressAction(
        labelEl,
        () => { if (this.filterEl) this.filterEl.value = this.filterEl.value === target ? "" : target; this.renderView(); },
        () => this.openPinnedFilterTarget(target)
      );
    }
  }

  renderQuickFilters() {
    if (!this.quickFiltersEl) return;
    this.quickFiltersEl.empty();
    const filters = (this.plugin.settings.quickFilters || [])
      .filter((f) => typeof f?.name === "string" && f.name.trim() && typeof f?.query === "string" && f.query.trim());
    this.quickFiltersEl.toggleClass("is-empty", !filters.length);
    if (!filters.length) return;
    const icon = this.quickFiltersEl.createSpan({ cls: "journal-timeline-filter-icon", text: "⚡" });
    icon.setAttribute("aria-hidden", "true");
    for (const filter of filters) {
      const name = filter.name.trim(), query = filter.query.trim();
      const active = this._quickFilterQueries.includes(query);
      const chip = this.quickFiltersEl.createDiv({ cls: "journal-timeline-chip" + (active ? " is-active" : "") });
      chip.setAttribute("role", "button");
      chip.setAttribute("aria-pressed", String(active));
      chip.tabIndex = 0;
      chip.title = `搜索：${query}`;
      chip.createSpan({ cls: "journal-timeline-chip-label", text: name });
      const toggle = () => this.toggleQuickFilter(query);
      chip.addEventListener("click", toggle);
      chip.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); } });
    }
  }

  matchesSearchQuery(entry, query) {
    const q = String(query || "").toLowerCase();
    return String(entry.text || "").toLowerCase().includes(q) || [...(entry.linkTargets || [])].some((t) => t.toLowerCase().includes(q));
  }

  getSearchSummary(query) {
    const q = String(query || "").trim().toLowerCase();
    const quickQueries = this._quickFilterQueries;
    let entries = quickQueries.length
      ? this.lastEntries.filter((e) => quickQueries.every((kq) => this.matchesSearchQuery(e, kq)))
      : this.lastEntries;
    if (quickQueries.length && q) entries = entries.filter((e) => this.matchesSearchQuery(e, q));
    const candidates = quickQueries.length
      ? [...new Set(entries.flatMap((e) => [...(e.linkTargets || [])])), ...(entries.some((e) => !e.hasLink) ? [UNLINKED_FILTER] : [])]
      : [...this._allTargets, UNLINKED_FILTER];
    const matches = candidates.filter((t) => filterLabel(t).toLowerCase().includes(q));
    const textMatchCount = entries.filter((e) => String(e.text || "").toLowerCase().includes(q)).length;
    return {
      matches,
      text: `${matches.length ? `链接匹配到 ${matches.length} 个` : "链接无匹配目标"}；${textMatchCount ? `正文匹配到 ${textMatchCount} 条` : "正文无匹配结果"}`
    };
  }

  applyFilter(entries) {
    let result = entries;
    if (this.options.exclude?.length) result = result.filter((e) => !this.options.exclude.some((t) => e.linkTargets?.has(t)));
    if (this.timeRangeFilter) {
      const start = this.timeRangeFilter.startDate ? dateTimeKey(this.timeRangeFilter.startDate, this.timeRangeFilter.startTime || "00:00:00") : null;
      const end = this.timeRangeFilter.endDate ? dateTimeKey(this.timeRangeFilter.endDate, this.timeRangeFilter.endTime || "23:59:59") : null;
      result = result.filter((e) => { const ts = dateTimeKey(e.date, e.time); return (!start || ts >= start) && (!end || ts <= end); });
    }
    if (this._quickFilterQueries.length) {
      result = result.filter((e) => this._quickFilterQueries.every((q) => this.matchesSearchQuery(e, q)));
    }
    const manualQuery = this.getActiveSearchQuery().toLowerCase();
    if (manualQuery) result = result.filter((e) => this.matchesSearchQuery(e, manualQuery));
    const selected = this.filterEl?.value;
    if (!selected) return result;
    return selected === UNLINKED_FILTER ? result.filter((e) => !e.hasLink) : result.filter((e) => !!e.linkTargets?.has(selected));
  }

  cleanupTempArchivedOptions(keepValue = this.filterEl?.value) {
    if (!this.filterEl) return;
    for (const o of Array.from(this.filterEl.options)) {
      if (o.dataset?.tempArchived && o.value !== keepValue) o.remove();
    }
  }

  _ensureTempArchivedOption(wanted) {
    if (!wanted || !this.plugin.settings.archiveEnabled || !(this.plugin.settings.archivedFilters || []).includes(wanted)) return false;
    this.cleanupTempArchivedOptions(wanted);
    if (!this.getFilterOptionValues().includes(wanted)) {
      const opt = this.filterEl.createEl("option", { value: wanted, text: `${wanted}（已归档）` });
      opt.dataset.tempArchived = "1";
    }
    this.filterEl.value = wanted;
    return true;
  }

  _selectFilterOption(wanted) {
    if (wanted === "" || this.getFilterOptionValues().includes(wanted)) { this.filterEl.value = wanted; return true; }
    return this._ensureTempArchivedOption(wanted);
  }

  async applyExternalFilter(filter) {
    if (this._initialRenderPromise) await this._initialRenderPromise;
    const wanted = filter || "";
    if (!this.filterEl) { this._pendingFilter = wanted; return; }
    if (this._selectFilterOption(wanted)) return void this.renderView();
    this._pendingFilter = wanted;
    await this.render(true);
  }

  applyPendingFilterIfAny() {
    if (this._pendingFilter === undefined) return;
    const wanted = this._pendingFilter;
    this._pendingFilter = undefined;
    if (!this.filterEl || this._selectFilterOption(wanted)) return;
    this.filterEl.value = "";
    new Notice("筛选目标未找到：" + filterLabel(wanted));
  }

  async applyExactTimeFilter(date, time) {
    this.clearFilterConditions(false);
    this.timeRangeFilter = { startDate: date, startTime: time, endDate: date, endTime: time };
    if (this.lastEntries.length && !this._rendering) await this.renderView();
    else await this.render();
  }

  openTimeRangeFilter() {
    new TimeRangeFilterModal(this.app, this.timeRangeFilter, (range) => { this.timeRangeFilter = range; this.renderView(); }).open();
  }

  async toggleSortOrder() {
    this.plugin.settings.sortOrder = this.plugin.settings.sortOrder === "asc" ? "desc" : "asc";
    await this.plugin.saveSettings();
    for (const r of [...this.plugin.renderers]) {
      try { r.resortEntries(); } catch (err) { reportError("refresh renderer failed", err, null); }
    }
  }

  resortEntries() {
    if (!this.lastEntries.length) return;
    this.plugin.sortEntries(this.lastEntries, this.options.sort || this.plugin.settings.sortOrder);
    this.renderView();
  }

  toggleSearch() {
    if (!this.searchWrapEl) return;
    const opening = this.searchWrapEl.classList.contains("is-hidden");
    const hadQuery = !!this.searchInputEl?.value;
    if (this._quickFilterQueries.length) this.clearSearchInput();
    else this.resetSearch();
    if (opening) {
      this.searchResultsEl?.removeClass("is-hidden");
      this.searchWrapEl.classList.remove("is-hidden");
      this.searchInputEl?.focus();
    } else {
      this.searchWrapEl.classList.add("is-hidden");
      if (hadQuery) this.renderView();
    }
  }

  resetSearch() {
    this.clearSearchInput();
    this._quickFilterQueries = [];
  }

  updateSearchResults() {
    if (!this.searchResultsEl || !this.searchInputEl) return;
    const q = (this.searchInputEl.value || "").trim().toLowerCase();
    this.searchResultsEl.empty();
    this.renderView();
    if (!q) return;
    const summary = this.getSearchSummary(q);
    const archived = new Set(this.plugin.settings.archiveEnabled ? this.plugin.settings.archivedFilters || [] : []);
    const pinned = new Set(this.plugin.settings.pinnedFilters || []);
    const current = this.filterEl?.value || "";
    this.searchResultsEl.createDiv({ cls: "journal-filter-search-empty", text: summary.text });
    for (const target of summary.matches.slice(0, 50)) {
      const item = this.searchResultsEl.createDiv({ cls: "journal-filter-search-item" });
      if (target === current) item.classList.add("is-active");
      if (archived.has(target)) item.classList.add("is-archived");
      item.textContent = `${pinned.has(target) ? "★ " : ""}${archived.has(target) ? "📦 " : ""}${filterLabel(target)}`;
      item.onclick = () => { this.resetSearch(); this.searchWrapEl.classList.add("is-hidden"); this.applyExternalFilter(target); };
    }
  }

  toggleQuickFilter(query) {
    if (!this.searchWrapEl || !this.searchInputEl) return;
    const i = this._quickFilterQueries.indexOf(query);
    if (i >= 0) this._quickFilterQueries.splice(i, 1);
    else this._quickFilterQueries.push(query);
    clearTimeout(this._searchDebounce);
    this._searchDebounce = null;
    if (!this.searchWrapEl.classList.contains("is-hidden") && this.getActiveSearchQuery()) this.updateSearchResults();
    else { if (this.searchWrapEl.classList.contains("is-hidden")) this.clearSearchInput(); this.renderView(); }
  }

  getHistoryRangeAction() {
    const days = this.plugin.settings.timelineRecentDays;
    if (days === 0) return { title: "全部历史（默认时间范围）", icon: "history", disabled: true };
    if (this.showAllHistory) return { title: `查看默认范围（近${days}天）`, icon: "calendar", disabled: false };
    return { title: "查看完整历史", icon: "history", disabled: false };
  }

  async onHistoryRangeButtonClick() {
    if (this.plugin.settings.timelineRecentDays === 0) return;
    this.showAllHistory = !this.showAllHistory;
    await this.renderView();
  }

  async archiveCurrentFilter() {
    if (!this.plugin.settings.archiveEnabled) return new Notice("请先在设置中启用归档功能");
    const target = this.filterEl?.value;
    if (!target) return new Notice("“全部”是默认视图，无需归档");
    await this.plugin.toggleArchivedFilter(target);
    this.filterEl.value = "";
    this.cleanupTempArchivedOptions();
    this._lastTargetsKey = null;
    this.updateFilterOptions();
    this.renderView();
    new Notice(`已归档：${filterLabel(target)}（下拉框不再显示）`);
  }

  async unarchiveCurrentFilter() {
    const target = this.filterEl?.value;
    if (!target || !(this.plugin.settings.archivedFilters || []).includes(target)) return;
    await this.plugin.toggleArchivedFilter(target);
    new Notice("已取消归档：" + filterLabel(target));
  }

  async togglePinCurrentFilter() {
    const target = this.filterEl?.value;
    if (!target) return new Notice("“全部”是默认视图，无需置顶");
    await this.plugin.togglePinnedFilter(target);
    this.plugin.refreshArchiveUI();
  }

  async openPinnedFilterTarget(target) {
    if (!target || target === UNLINKED_FILTER) return new Notice(target === UNLINKED_FILTER ? "“无链接”没有对应文件" : "置顶目标为空");
    let file = this.app.metadataCache.getFirstLinkpathDest(target, "");
    if (!(file instanceof TFile)) {
      const clean = target.replace(/\.md$/i, "");
      file = this.app.vault.getMarkdownFiles().find((c) => c.basename === clean || c.path.replace(/\.md$/i, "") === clean) || null;
    }
    if (!(file instanceof TFile)) return new Notice("找不到对应文件：" + target);
    try { await this.plugin.openFileInWorkspace(file); }
    catch (err) { reportError("open pinned filter target failed", err, null); new Notice("打开文件失败：" + target); }
  }

  showMoreMenu(event) {
    const menu = new Menu();
    const target = this.filterEl?.value || "";
    const pinned = !!target && this.plugin.settings.pinnedFilters.includes(target);
    const archived = !!target && this.plugin.settings.archivedFilters.includes(target);

    menu.addItem((item) => item.setTitle(pinned ? "取消置顶当前文件" : "置顶当前文件").setIcon(pinned ? "star" : "star-off").setDisabled(!target).onClick(() => this.togglePinCurrentFilter()));
    if (archived || this.plugin.settings.archiveEnabled) {
      menu.addItem((item) => item.setTitle(archived ? "取消归档当前文件" : "归档当前文件").setIcon(archived ? "archive-restore" : "archive").setDisabled(!target).onClick(() => (archived ? this.unarchiveCurrentFilter() : this.archiveCurrentFilter())));
    }
    menu.addSeparator();
    const hist = this.getHistoryRangeAction();
    menu.addItem((item) => item.setTitle("重置所有筛选").setIcon("home").setDisabled(!this.hasActiveFilters()).onClick(() => this.goHome()));
    menu.addItem((item) => item.setTitle("筛选卡片时间" + (this.timeRangeFilter ? "（已启用）" : "")).setIcon("calendar").onClick(() => this.openTimeRangeFilter()));
    menu.addItem((item) => item.setTitle(hist.title).setIcon(hist.icon).setDisabled(hist.disabled).onClick(() => this.onHistoryRangeButtonClick()));
    menu.addItem((item) => item.setTitle(this.plugin.settings.sortOrder === "asc" ? "切换为降序（新→旧）" : "切换为升序（旧→新）").setIcon("arrow-up-down").onClick(() => this.toggleSortOrder()));
    menu.addItem((item) => item.setTitle("全部展开").setIcon("chevrons-up-down").onClick(() => this.setAllHeadingsCollapse("none")));
    menu.addItem((item) => item.setTitle("折叠到年").setIcon("chevrons-up").onClick(() => this.setAllHeadingsCollapse("year")));
    menu.addItem((item) => item.setTitle("折叠到月").setIcon("chevrons-up").onClick(() => this.setAllHeadingsCollapse("month")));
    menu.addItem((item) => item.setTitle("折叠到日").setIcon("chevrons-up").onClick(() => this.setAllHeadingsCollapse("date")));
    menu.addSeparator();
    menu.addItem((item) => item.setTitle("复制当前链接").setIcon("link").onClick(() => this.plugin.writeClipboard(buildFilterMarkdownLink(target), "已复制筛选链接")));
    menu.addItem((item) => item.setTitle("导出当前卡片").setIcon("download").onClick(() => this.exportTimeline()));
    menu.showAtMouseEvent(event);
  }

  bindInternalLinks(el, sourcePath) {
    if (!el) return;
    for (const link of el.querySelectorAll("a.internal-link")) {
      if (link.dataset.journalFlowBound) continue;
      link.dataset.journalFlowBound = "1";
      link.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const href = link.getAttribute("data-href") || link.getAttribute("href");
        if (href) this.app.workspace.openLinkText(href, sourcePath || "", e.ctrlKey || e.metaKey || e.button === 1);
      });
    }
  }

  bindTaskCheckboxes(containerEl, entry) {
    if (!containerEl || !entry.taskLineNumbers?.length) return;
    const boxes = containerEl.querySelectorAll('input[type="checkbox"]');
    const count = Math.min(boxes.length, entry.taskLineNumbers.length);
    for (let i = 0; i < count; i++) {
      const cb = boxes[i];
      if (cb.dataset.journalFlowTaskBound) continue;
      cb.dataset.journalFlowTaskBound = "1";
      cb.disabled = false;
      const textIdx = entry.taskTextIndexes?.[i] ?? -1;
      cb.addEventListener("click", (e) => {
        e.stopPropagation();
        Promise.resolve().then(async () => {
          const next = cb.checked;
          try {
            if (!(await this.toggleTaskInSource(entry, entry.taskLineNumbers[i], next))) { cb.checked = !next; return; }
            if (textIdx >= 0) {
              const lines = entry.text.split("\n");
              if (textIdx < lines.length) { lines[textIdx] = setTaskLineChecked(lines[textIdx], next); entry.text = lines.join("\n"); }
            }
          } catch (err) {
            cb.checked = !next;
            reportError("toggle task failed", err, "修改任务状态失败");
            return;
          }
          try {
            const card = containerEl.closest(".journal-time-card");
            if (this._activeViewRenders) await this.renderView();
            else if (card?.isConnected) {
              const textEl = card.querySelector(".journal-time-card-text");
              if (textEl) { textEl.empty(); await this.renderMarkdown(entry.text, textEl, entry.sourcePath, entry); }
            }
          } catch (err) { reportError("refresh after task toggle failed", err, "任务已保存，但时间轴显示更新失败"); }
        });
      });
    }
  }

  async processFileLines(file, transform) {
    const guard = this._markSelfModify(file.path);
    try {
      let result;
      await this.plugin.runWithAllowedTimestampMutation(() =>
        this.app.vault.process(file, (data) => {
          const hasCrlf = data.includes("\r\n");
          const lines = splitLines(data);
          result = transform(lines, data);
          return result?.changed ? lines.join(hasCrlf ? "\r\n" : "\n") : data;
        })
      );
      return { guard, result };
    } catch (err) {
      this._clearSelfModify(file.path, guard);
      throw err;
    }
  }

  async toggleTaskInSource(entry, sourceLine, checked) {
    const file = this.app.vault.getAbstractFileByPath(entry.sourcePath);
    if (!(file instanceof TFile)) throw new Error("找不到源文件：" + entry.sourcePath);
    let matchedTask = false, unsupportedStatus = false;
    const { guard } = await this.processFileLines(file, (lines) => {
      let targetIdx = -1;
      for (const c of [sourceLine, sourceLine - 1, sourceLine + 1]) {
        if (c >= 0 && c < lines.length && TASK_LINE_RE.test(lines[c])) { targetIdx = c; break; }
      }
      if (targetIdx === -1) return { changed: false };
      const match = lines[targetIdx].match(TASK_LINE_RE);
      if (!match) return { changed: false };
      matchedTask = true;
      if (match[2] !== " " && match[2].toLowerCase() !== "x") { unsupportedStatus = true; return { changed: false }; }
      lines[targetIdx] = setTaskLineChecked(lines[targetIdx], checked);
      entry.taskLineNumbers = entry.taskLineNumbers.map((l) => (l === sourceLine ? targetIdx : l));
      return { changed: true };
    });
    if (unsupportedStatus) { this._clearSelfModify(entry.sourcePath, guard); return false; }
    if (!matchedTask) { this._clearSelfModify(entry.sourcePath, guard); throw new Error("找不到对应的任务行：" + sourceLine); }
    this.plugin.fileCache.delete(entry.sourcePath);
    return true;
  }

  bindTimeClick(timeEl, entry) {
    timeEl.title = "单击跳转到原文 · 长按进入编辑";
    let longPressFired = false, lastType = "mouse", lastDown = 0;
    const triggerEdit = () => {
      longPressFired = true;
      navigator.vibrate?.(30);
      this.jumpToSource(entry, "edit", { focusForInput: true, requireTodayDailyNote: false });
    };
    bindLongPress(timeEl, triggerEdit, {
      onAnyPointerDown: (e) => { lastType = e.pointerType || "mouse"; lastDown = Date.now(); },
      onPointerDown: (e) => { e.stopPropagation(); longPressFired = false; },
      isActive: () => !longPressFired
    });
    timeEl.addEventListener("click", (e) => {
      e.preventDefault(); e.stopPropagation();
      if (longPressFired) { longPressFired = false; return; }
      this.jumpToSource(entry, "preview");
    });
    timeEl.addEventListener("contextmenu", (e) => {
      e.preventDefault(); e.stopPropagation();
      if (lastType !== "mouse" && Date.now() - lastDown <= LONG_PRESS_MS + 1000 && !longPressFired) triggerEdit();
    });
  }

  bindCardLongPress(cardEl, entry) {
    let suppressUntil = 0, lastType = "mouse", lastDown = 0, menuHandled = false;
    const openMenu = (x, y) => {
      menuHandled = true;
      if (!cardEl.isConnected || !this._mounted) return;
      suppressUntil = Date.now() + 1200;
      navigator.vibrate?.(30);
      this.showCardContextMenu(entry, x, y);
    };
    bindLongPress(cardEl, (pos) => openMenu(pos.clientX, pos.clientY), {
      onAnyPointerDown: (e) => { lastType = e.pointerType || "mouse"; lastDown = Date.now(); menuHandled = false; },
      shouldStart: (e) => !e.target?.closest?.(".journal-time-card-time"),
      isActive: () => !menuHandled
    });
    cardEl.addEventListener("contextmenu", (e) => {
      if (e.target?.closest?.(".journal-time-card-time")) return;
      e.preventDefault();
      if (lastType !== "mouse" && Date.now() - lastDown <= LONG_PRESS_MS + 1000) { e.stopPropagation(); if (menuHandled) return; }
      openMenu(e.clientX, e.clientY);
    });
    cardEl.addEventListener("click", (e) => {
      if (Date.now() < suppressUntil) { e.preventDefault(); e.stopPropagation(); suppressUntil = 0; }
    }, true);
  }

  showCardContextMenu(entry, x, y) {
    const menu = new Menu();
    menu.addItem((i) => i.setTitle("编辑").setIcon("pencil").onClick(() => this.jumpToSource(entry, "edit", { focusForInput: true, requireTodayDailyNote: false })));
    menu.addItem((i) => i.setTitle("引用").setIcon("quote").onClick(() => this.quoteEntry(entry).catch((err) => reportError("quote entry failed", err, "引用失败"))));
    menu.addItem((i) => i.setTitle("复制").setIcon("copy").onClick(() => this.plugin.writeClipboard(entry.text || "", "已复制内容")));
    menu.addItem((i) => i.setTitle("删除").setIcon("trash").onClick(() => this.deleteEntry(entry)));
    menu.showAtPosition({ x, y });
  }

  async quoteEntry(entry) {
    const sourceFile = this.app.vault.getAbstractFileByPath(entry.sourcePath);
    if (!(sourceFile instanceof TFile)) return new Notice("找不到引用来源：" + entry.sourcePath);
    const sameTime = (await this.getFileEntries(sourceFile, true)).filter((c) => c.date === entry.date && c.time === entry.time);
    if (!sameTime.length) return new Notice(`来源中已找不到 ${entry.date} ${entry.time} 的时间块`);
    const sig = String(entry.text || "").replace(/\s+/g, " ").slice(0, 80);
    const matching = sig ? sameTime.filter((c) => c.text.replace(/\s+/g, " ").startsWith(sig)) : [];
    const sourceEntry = (matching.length ? matching : sameTime).sort((a, b) => Math.abs(a.line - entry.line) - Math.abs(b.line - entry.line))[0];

    const target = await this.plugin.openTodayDailyNote();
    if (!target) return;
    const { file: targetFile, leaf, editor } = target;
    if (!(targetFile instanceof TFile) || !editor) return new Notice("已打开今日日记，但未获取到编辑器，无法插入引用");

    const quoteLines = String(sourceEntry.text || "").split("\n").map((l) => (l ? `> ${l}` : ">"));
    const url = escapeMarkdownLinkUrl(this.plugin.buildObsidianFileUrl(sourceFile.path));
    const quote = [`> [!quote] [${sourceEntry.date} ${sourceEntry.time}](${url})`, ...quoteLines].join("\n");
    const insertionText = this.plugin.formatInsertedTimeBlock(`- ${moment().format("HH:mm:ss ")}`, `${quote}\n`);
    const placement = this.plugin.getTimeBlockInsertion(editor, insertionText);
    if (!placement) return new Notice(`未找到读取标题“${this.plugin.settings.timelineReadHeading}”，未插入引用`);

    const prev = editor.getValue();
    const guard = this._markSelfModify(targetFile.path);
    try {
      await this.plugin.runWithAllowedTimestampMutation(() => editor.replaceRange(placement.insertion, placement.position));
      if (editor.getValue() === prev) throw new Error("编辑器未接受引用插入（可能被只读保护拦截）");
      this.plugin._quickCaptureIndentSnapshots.set(targetFile.path, editor.getValue());
      this.plugin.fileCache.delete(targetFile.path);
      this.scheduleRefresh();
    } catch (err) {
      this._clearSelfModify(targetFile.path, guard);
      throw err;
    }
    try {
      this.plugin._suppressKeyboardUntil = 0;
      await this.plugin.focusEditorAt(editor, editor.offsetToPos(placement.cursorOffset), leaf, { focusForInput: true });
    } catch (err) {
      reportError("failed to focus quoted daily note", err, null);
      new Notice("引用已写入今日日记，但无法定位光标");
    }
  }

  async deleteEntry(entry) {
    const file = this.app.vault.getAbstractFileByPath(entry.sourcePath);
    if (!(file instanceof TFile)) return new Notice("找不到源文件：" + entry.sourcePath);
    const startLine = entry.line;
    const endLine = typeof entry.endLine === "number" ? entry.endLine : entry.line;
    try {
      await this.processFileLines(file, (lines) => {
        if (startLine < 0 || startLine >= lines.length || endLine < startLine || endLine >= lines.length) return { changed: false };
        lines.splice(startLine, endLine - startLine + 1);
        return { changed: true };
      });
      this.plugin.fileCache.delete(entry.sourcePath);
      if (!(await this.applyDeletedEntry(entry, startLine, endLine))) this.scheduleRefresh();
    } catch (err) {
      reportError("delete entry failed", err, "删除失败");
    }
  }

  async applyDeletedEntry(entry, startLine, endLine) {
    if (this._rendering || this._activeViewRenders || !this.listEl || !this.filterEl) return false;
    const cards = Array.from(this.listEl.querySelectorAll(".journal-time-card"));
    const card = cards.find((el) => el.dataset.sourcePath === entry.sourcePath && Number(el.dataset.entryLine) === entry.line);
    const entryIndex = this.lastEntries.indexOf(entry);
    if (!card || entryIndex < 0) return false;
    const oldFilter = this.filterEl.value;
    const removedLines = endLine - startLine + 1;
    this.lastEntries.splice(entryIndex, 1);
    const cardsByLine = new Map(cards.filter((el) => el.dataset.sourcePath === entry.sourcePath).map((el) => [Number(el.dataset.entryLine), el]));
    for (const cur of this.lastEntries) {
      if (cur.sourcePath !== entry.sourcePath || cur.line <= endLine) continue;
      const curCard = cardsByLine.get(cur.line);
      cur.line -= removedLines;
      cur.endLine -= removedLines;
      cur.taskLineNumbers = cur.taskLineNumbers.map((l) => l - removedLines);
      if (curCard) curCard.dataset.entryLine = String(cur.line);
    }
    this.plugin.lastKnownEntries = this.lastEntries;
    this._allTargets = this.collectLinkTargets(this.lastEntries);
    this.updateFilterOptions();
    this.renderQuickFilters();
    this.renderPinnedFilters();
    this.filteredEntries = this.applyFilter(this.lastEntries);
    if (this.filterEl.value !== oldFilter) { await this.renderView(); return true; }
    this.removeTimelineCard(card);
    return true;
  }

  removeTimelineCard(card) {
    if (!card || !this.listEl || !card.isConnected) return;
    card.remove();
    const children = Array.from(this.listEl.children);
    for (let i = children.length - 1; i >= 0; i--) {
      const level = HEADING_LEVELS[children[i].tagName] || 0;
      if (!level) continue;
      let hasCard = false;
      for (let j = i + 1; j < children.length; j++) {
        const nextLevel = HEADING_LEVELS[children[j].tagName] || 0;
        if (nextLevel && (level === 3 || nextLevel <= level)) break;
        if (children[j].classList.contains("journal-time-card")) { hasCard = true; break; }
      }
      if (!hasCard) children[i].remove();
    }
    if (!this.filteredEntries.length) this.renderEmptyState();
    else if (this.statusEl) this.statusEl.setText(`${this.filteredEntries.length} 条`);
  }

  async jumpToSource(entry, forceMode, options = {}) {
    const file = this.app.vault.getAbstractFileByPath(entry.sourcePath);
    if (!file) return new Notice("找不到源文件：" + entry.sourcePath);
    const endLine = typeof entry.endLine === "number" ? entry.endLine : entry.line;
    const endCh = typeof entry.endCh === "number" ? entry.endCh : 0;
    try {
      if (forceMode === "edit") {
        if (options.focusForInput) this.plugin._suppressKeyboardUntil = 0;
        const leaf = await this.plugin.openFileInWorkspace(file, undefined, true, !options.focusForInput);
        const editor = await this.plugin.ensureSourceMode(leaf);
        if (editor) {
          await this.plugin.focusEditorAt(editor, { line: endLine, ch: endCh }, leaf, {
            focusForInput: !!options.focusForInput,
            requireTodayDailyNote: options.requireTodayDailyNote ?? false
          });
          return editor;
        }
        leaf.setEphemeralState({ line: endLine });
        new Notice("已打开源文件，但未获取到编辑器，无法精确定位到行尾");
        return null;
      }
      const leaf = await this.plugin.openFileInWorkspace(file, { line: endLine, focus: false }, true, true);
      scrollLeafToLine(leaf, endLine);
      await sleep(90);
      scrollLeafToLine(leaf, endLine);
      return null;
    } catch (err) {
      reportError("jump failed", err, "跳转失败");
      return null;
    }
  }

  async render(force) {
    if (!this._mounted) return;
    if (this._rendering) { this._pendingRefresh = true; return; }
    this._rendering = true;
    const t0 = performance.now();
    try {
      if (this.statusEl) this.statusEl.setText("加载中…");
      const entries = await this.collectEntries(force);
      if (!this._mounted) return;
      this.lastEntries = entries;
      this.plugin.lastKnownEntries = entries;
      this._allTargets = this.collectLinkTargets(entries);
      this.updateFilterOptions();
      this.applyPendingFilterIfAny();
      await this.renderView(t0);
    } catch (err) {
      console.error("[journal-flow]", err);
      if (this.listEl && this._mounted) { this.listEl.empty(); this.listEl.createEl("p", { text: "渲染出错：" + errorMessage(err) }); }
      if (this.statusEl) this.statusEl.setText("");
    } finally {
      this._rendering = false;
      if (this._pendingRefresh && this._mounted) { this._pendingRefresh = false; this.scheduleRefresh(); }
    }
  }

  async renderView(t0) {
    if (!this._mounted || !this.filterEl || !this.listEl) return;
    this._activeViewRenders++;
    try {
      const token = ++this._renderToken;
      const recentCutoff = this.plugin.settings.timelineRecentDays > 0 ? this.getRecentHistoryCutoff() : null;
      this.listEl.toggleClass("is-horizontal-date", !!this.plugin.settings.compactDateHeading);
      this.listEl.toggleClass("has-time-card-border", !!this.plugin.settings.timeCardBorder);
      this.listEl.addClass("click-time-enabled");
      this.renderQuickFilters();
      this.renderPinnedFilters();
      const filtered = this.applyFilter(this.lastEntries);
      const visible = this.shouldLimitToRecent() ? filtered.filter((e) => e.date >= recentCutoff) : filtered;
      this.filteredEntries = visible;
      this.listEl.empty();
      if (!visible.length) return void this.renderEmptyState();

      const appendHeading = (frag, tag, cls, key, val) => {
        const el = document.createElement(tag);
        el.className = cls;
        el.dataset[key] = val;
        el.textContent = val;
        frag.appendChild(el);
      };
      let lastYear = null, lastMonth = null, lastDate = null;
      for (let i = 0; i < visible.length; i += RENDER_BATCH) {
        if (token !== this._renderToken || !this._mounted) return;
        const frag = document.createDocumentFragment(), tasks = [];
        const end = Math.min(i + RENDER_BATCH, visible.length);
        for (let p = i; p < end; p++) {
          const entry = visible[p];
          const year = entry.date.slice(0, 4);
          if (year !== lastYear) { appendHeading(frag, "h1", "journal-timeline-year-heading", "year", year); lastYear = year; lastMonth = lastDate = null; }
          if (entry.month !== lastMonth) { appendHeading(frag, "h2", "journal-timeline-month-heading", "month", entry.month); lastMonth = entry.month; lastDate = null; }
          if (entry.date !== lastDate) { appendHeading(frag, "h3", "journal-timeline-date-heading", "date", entry.date); lastDate = entry.date; }

          const card = document.createElement("div");
          card.className = "journal-time-card" + (!entry.hasLink ? " is-unlinked" : "");
          card.dataset.sourcePath = entry.sourcePath;
          card.dataset.entryLine = String(entry.line);
          this.bindCardLongPress(card, entry);

          const timeEl = document.createElement("span");
          timeEl.className = "journal-time-card-time";
          timeEl.textContent = entry.time;
          this.bindTimeClick(timeEl, entry);

          const textEl = document.createElement("div");
          textEl.className = "journal-time-card-text markdown-rendered";
          card.append(timeEl, textEl);
          frag.appendChild(card);
          tasks.push(this.renderMarkdown(entry.text, textEl, entry.sourcePath, entry));
        }
        this.listEl.appendChild(frag);
        await Promise.all(tasks);
        if (end < visible.length) await sleep(0);
      }
      if (token !== this._renderToken || !this._mounted) return;
      const elapsed = typeof t0 === "number" ? Math.round(performance.now() - t0) : 0;
      const rangeLabel = this.shouldLimitToRecent() ? `近${this.plugin.settings.timelineRecentDays}天` : "全部历史";
      if (this.statusEl) this.statusEl.setText(`${rangeLabel} · ${visible.length} 条${elapsed ? ` · ${elapsed}ms` : ""}`);
      this.setupCollapsibleHeadings();
    } finally {
      this._activeViewRenders--;
    }
  }

  renderEmptyState() {
    if (!this.listEl || !this.filterEl) return;
    this.listEl.empty();
    let msg;
    if (this._readFolderInvalid) msg = `读取文件夹不存在或不是文件夹：${this._readFolderPath}`;
    else if (this._dailyFolderMissing) msg = "请在 Obsidian 设置 → 核心插件 → 日记中设置日记文件夹。";
    else if (!this.lastEntries.length) {
      const heading = String(this.plugin.settings.timelineReadHeading || "").trim();
      msg = /^(#{1,6})[ \t]+.+/.test(heading)
        ? `未找到“${heading}”标题下的 “- hh:mm:ss” 格式时间块。`
        : "读取标题格式无效，请填写 Markdown 标题（如 ## Memos）。";
    } else if (this.shouldLimitToRecent()) msg = `近${this.plugin.settings.timelineRecentDays}天内没有时间块；可在插件设置中调整默认显示范围。`;
    else msg = `当前筛选下无结果（共 ${this.lastEntries.length} 条时间块，筛选：${filterLabel(this.filterEl.value)}）。`;
    this.listEl.createEl("p", { text: msg });
    if (this.statusEl) this.statusEl.setText("");
  }

  async renderMarkdown(markdown, element, sourcePath, entry) {
    try { await MarkdownRenderer.render(this.app, markdown, element, sourcePath, this.plugin); }
    catch (err) { element.textContent = markdown; console.error(err); }
    this.bindInternalLinks(element, sourcePath);
    if (entry) this.bindTaskCheckboxes(element, entry);
  }

  syncHeadingArrow(el) {
    const arrow = el.querySelector(".journal-timeline-collapse-arrow");
    if (arrow) arrow.textContent = el.classList.contains("is-collapsed") ? "▸" : "▾";
  }

  setAllHeadingsCollapse(targetLevel) {
    if (!this.listEl) return;
    for (const el of this.listEl.children) {
      const level = HEADING_LEVELS[el.tagName];
      if (!level) continue;
      const collapse = (targetLevel === "year" && level === 1) || (targetLevel === "month" && level === 2) || (targetLevel === "date" && level === 3);
      el.classList.toggle("is-collapsed", collapse);
      this.syncHeadingArrow(el);
    }
    this.updateHeadingsVisibility();
  }

  setupCollapsibleHeadings() {
    if (!this.listEl) return;
    for (const el of this.listEl.children) {
      if (!HEADING_LEVELS[el.tagName] || el.dataset.collapsibleBound) continue;
      el.dataset.collapsibleBound = "1";
      el.classList.add("journal-timeline-collapsible");
      const arrow = document.createElement("span");
      arrow.className = "journal-timeline-collapse-arrow";
      el.prepend(arrow);
      this.syncHeadingArrow(el);
      el.addEventListener("click", () => { el.classList.toggle("is-collapsed"); this.syncHeadingArrow(el); this.updateHeadingsVisibility(); });
    }
    this.updateHeadingsVisibility();
  }

  updateHeadingsVisibility() {
    if (!this.listEl) return;
    let hiddenDepth = 0;
    for (const el of this.listEl.children) {
      const level = HEADING_LEVELS[el.tagName];
      if (level) {
        if (hiddenDepth >= level) hiddenDepth = 0;
        el.style.display = hiddenDepth > 0 ? "none" : "";
        if (hiddenDepth === 0 && el.classList.contains("is-collapsed")) hiddenDepth = level;
      } else {
        el.style.display = hiddenDepth > 0 ? "none" : "";
      }
    }
  }

  async goHome() {
    try {
      const leaf = await this.plugin.activateView();
      if (leaf?.view instanceof TimelineView && leaf.view.renderer) return void (await leaf.view.renderer.resetToHome());
    } catch (err) { reportError("goHome failed", err, null); }
    await this.resetToHome();
  }

  async resetToHome() {
    this.clearFilterConditions(true);
    if (this.lastEntries.length) await this.renderView();
    else await this.render(true);
    requestAnimationFrame(() => {
      if (this.listEl) this.listEl.scrollTop = 0;
      if (this.containerEl) this.containerEl.scrollTop = 0;
    });
  }

  async exportTimeline() {
    const entries = this.filteredEntries || [];
    if (!entries.length) return new Notice("当前筛选下没有可导出的内容");
    const filterValue = filterLabel(this.filterEl?.value || "");
    const m = moment();
    const dateStr = m.format("YYYY-MM-DD"), timeStr = m.format("HHmmss");
    const folder = stripSlashes(this.plugin.settings.exportFolder) || this.plugin.getDailyNotesFolder() || "";
    const vars = {
      title: filterValue !== "全部" ? filterValue : "时间轴视图",
      date: dateStr, time: timeStr, datetime: `${dateStr.replace(/-/g, "")}${timeStr}`,
      year: m.format("YYYY"), month: m.format("MM"), day: m.format("DD"),
      count: String(entries.length), folder: folder ? folder.split("/").pop() : "", filter: filterValue
    };
    const template = this.plugin.settings.exportNameTemplate || "{{title}}-{{datetime}}";
    const base = template
      .replace(/\{\{(\w+)\}\}/g, (match, k) => (Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : match))
      .trim().replace(/[\\:*?"<>|]/g, "-").replace(/\.md$/, "") || `${EXPORT_PREFIX}${vars.datetime}`;
    let path = folder ? `${folder}/${base}.md` : `${base}.md`, idx = 1;
    while (this.app.vault.getAbstractFileByPath(path)) path = folder ? `${folder}/${base}-${idx++}.md` : `${base}-${idx++}.md`;

    const lines = [`> **${vars.title}**`, `> 导出时间：${m.format("YYYY-MM-DD HH:mm:ss")} · 共 ${entries.length} 条`, ""];
    let lastYear = null, lastMonth = null, lastDate = null;
    for (const e of entries) {
      const year = e.date.slice(0, 4);
      if (year !== lastYear) { lines.push(`# ${year}`, ""); lastYear = year; lastMonth = lastDate = null; }
      if (e.month !== lastMonth) { lines.push(`## ${e.month}`, ""); lastMonth = e.month; lastDate = null; }
      if (e.date !== lastDate) { lines.push(`### ${e.date}`, ""); lastDate = e.date; }
      lines.push(`#### ${e.time}`, "", e.text, "");
    }
    try {
      const file = await this.app.vault.create(path, lines.join("\n"));
      await this.app.workspace.getLeaf(true).openFile(file);
      new Notice("已导出：" + path);
    } catch (err) { reportError("export failed", err, "导出失败"); }
  }
}

// ==================== 5. 视图与设置页 ====================
class TimelineView extends ItemView {
  constructor(leaf, plugin) { super(leaf); this.plugin = plugin; this.renderer = null; }
  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return "时间轴视图"; }
  getIcon() { return "git-branch"; }
  async onOpen() { this.renderer = new TimelineRenderer(this.plugin, this.contentEl, { live: true }); await this.renderer.mount(); }
  async onClose() { if (this.renderer) { await this.renderer.unmount(); this.renderer = null; } }
  async applyExternalFilter(filter) { if (this.renderer) await this.renderer.applyExternalFilter(filter); }
}

class JournalFlowSettingTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }

  renderChipList(containerEl, items, onRemove, onItemsChanged) {
    if (!items.length) return;
    const wrap = containerEl.createDiv({ cls: "journal-settings-chips" });
    for (const target of items) {
      const chip = wrap.createDiv({ cls: "journal-settings-chip" });
      chip.createSpan({ cls: "journal-settings-chip-label", text: filterLabel(target) });
      const xBtn = chip.createEl("button", { cls: "journal-settings-chip-x", text: "×" });
      xBtn.setAttribute("aria-label", "移除");
      xBtn.title = "移除";
      xBtn.onclick = async (e) => {
        e.preventDefault(); e.stopPropagation();
        await onRemove(target);
        this.plugin.refreshArchiveUI();
        const nextBtn = chip.nextElementSibling?.querySelector("button") || chip.previousElementSibling?.querySelector("button");
        chip.remove();
        if (!items.length) wrap.remove();
        onItemsChanged?.(items.length);
        if (nextBtn?.isConnected) nextBtn.focus({ preventScroll: true });
      };
    }
  }

  addToggleSetting(containerEl, name, desc, key, onChanged) {
    new Setting(containerEl).setName(name).setDesc(desc).addToggle((t) =>
      t.setValue(!!this.plugin.settings[key]).onChange(async (v) => {
        this.plugin.settings[key] = !!v;
        await this.plugin.saveSettings();
        await onChanged?.(!!v);
      })
    );
  }

  async saveAndRefreshQuickFilters(containerEl, onChanged) {
    await this.plugin.saveSettings();
    this.plugin.refreshQuickFiltersUI();
    this.renderQuickFilterRows(containerEl, onChanged);
    onChanged?.();
  }

  renderQuickFilterRows(containerEl, onChanged) {
    containerEl.empty();
    const list = this.plugin.settings.quickFilters || [];
    list.forEach((filter, index) => {
      const move = async (offset) => {
        const dest = index + offset;
        if (dest < 0 || dest >= list.length) return;
        [list[index], list[dest]] = [list[dest], list[index]];
        await this.saveAndRefreshQuickFilters(containerEl, onChanged);
      };
      const setting = new Setting(containerEl)
        .setName(`快捷筛选 ${index + 1}`)
        .setDesc("配置名称和搜索内容。")
        .addText((t) => {
          t.setPlaceholder("显示名称").setValue(filter.name).onChange(async (v) => { filter.name = v; await this.plugin.saveSettings(); this.plugin.refreshQuickFiltersUI(); });
          t.inputEl.setAttribute("aria-label", `快捷筛选 ${index + 1} 显示名称`);
          t.inputEl.addClass("journal-settings-quick-filter-name");
        })
        .addText((t) => {
          t.setPlaceholder("搜索内容").setValue(filter.query).onChange(async (v) => { filter.query = v; await this.plugin.saveSettings(); this.plugin.refreshQuickFiltersUI(); });
          t.inputEl.setAttribute("aria-label", `快捷筛选 ${index + 1} 搜索内容`);
          t.inputEl.addClass("journal-settings-quick-filter-query");
        })
        .addButton((b) => b.setButtonText("↑").setTooltip("上移").setDisabled(index === 0).onClick(() => move(-1)))
        .addButton((b) => b.setButtonText("↓").setTooltip("下移").setDisabled(index === list.length - 1).onClick(() => move(1)))
        .addButton((b) => b.setButtonText("移除").setWarning().onClick(async () => {
          list.splice(index, 1);
          await this.saveAndRefreshQuickFilters(containerEl, onChanged);
        }));
      setting.settingEl.addClass("journal-settings-quick-filter-row");
    });
  }

  display() {
    const { containerEl: rootEl } = this;
    const scrollPositions = [];
    for (let el = rootEl; el; el = el.parentElement) if (el.scrollTop > 0) scrollPositions.push([el, el.scrollTop]);
    const windowScrollY = window.scrollY;
    rootEl.empty();

    const tabs = [["display", "视图与显示"], ["filters", "筛选抽屉"], ["export", "导出与反馈"]];
    const tabNav = rootEl.createDiv({ cls: "journal-settings-tabs" });
    tabNav.setAttribute("role", "tablist");
    tabNav.setAttribute("aria-label", "Journal Flow 设置分类");
    const tabButtons = {}, panels = {};
    for (const [id, label] of tabs) {
      const btn = tabNav.createEl("button", { text: label, cls: "journal-settings-tab" });
      btn.type = "button"; btn.setAttribute("role", "tab"); btn.id = `journal-flow-settings-tab-${id}`;
      const panel = rootEl.createDiv({ cls: "journal-settings-panel" });
      panel.setAttribute("role", "tabpanel"); panel.id = `journal-flow-settings-panel-${id}`;
      btn.setAttribute("aria-controls", panel.id); panel.setAttribute("aria-labelledby", btn.id);
      tabButtons[id] = btn; panels[id] = panel;
    }
    if (!tabs.some(([id]) => id === this.activeSettingsTab)) this.activeSettingsTab = "display";
    const updateActiveTab = () => {
      for (const [id] of tabs) {
        const active = id === this.activeSettingsTab;
        tabButtons[id].classList.toggle("is-active", active);
        tabButtons[id].setAttribute("aria-selected", String(active));
        tabButtons[id].tabIndex = active ? 0 : -1;
        panels[id].hidden = !active;
      }
    };
    for (const [id] of tabs) tabButtons[id].onclick = () => { this.activeSettingsTab = id; updateActiveTab(); };
    updateActiveTab();

    const { display: displayEl, filters: filtersEl, export: exportEl } = panels;

    displayEl.createEl("h3", { text: "时间轴" });
    new Setting(displayEl).setName("读取标题").setDesc("只读取该 Markdown 标题下的时间块；输入完整标题（如 ## Memos），并包含其子标题内容。")
      .addText((t) => t.setPlaceholder("## Memos").setValue(this.plugin.settings.timelineReadHeading).onChange(async (v) => {
        this.plugin.settings.timelineReadHeading = v.trim();
        await this.plugin.saveSettings();
        await this.plugin.refreshTimelineSourceSettings();
      }));
    new Setting(displayEl).setName("时间轴默认显示范围").setDesc("主页显示所选天数内的记录；搜索和筛选仍查询全部历史。")
      .addDropdown((d) => {
        HISTORY_DAYS_OPTIONS.forEach((days) => d.addOption(String(days), `最近 ${days} 天`));
        d.addOption("0", "全部历史").setValue(String(this.plugin.settings.timelineRecentDays)).onChange(async (v) => {
          this.plugin.settings.timelineRecentDays = Number(v);
          await this.plugin.saveSettings();
          this.plugin.refreshArchiveUI();
        });
      });
    this.addToggleSetting(displayEl, "启动时打开时间轴", "启动 Obsidian 后自动打开时间轴视图。", "autoOpenOnStartup");

    displayEl.createEl("h3", { text: "编辑行为" });
    new Setting(displayEl).setName("插入时间卡片的位置").setDesc("可插入到读取标题的开头或读取标题末尾。")
      .addDropdown((d) => d.addOption("heading_start", "读取标题开头").addOption("heading_end", "读取标题末尾")
        .setValue(this.plugin.settings.timeBlockInsertPosition).onChange(async (v) => {
          this.plugin.settings.timeBlockInsertPosition = v === "heading_start" ? "heading_start" : "heading_end";
          await this.plugin.saveSettings();
        }));
    this.addToggleSetting(displayEl, "保护时间戳不被编辑", "锁定行首时间戳以避免误改；删除整块时间卡片仍可用。关闭后仍会高亮。", "journalFlowReadonlyTimestamps");
    this.addToggleSetting(displayEl, "日记回车自动缩进", "仅对读取标题范围内的日记生效：回车、粘贴、快速追加和插入时间块的正文按缩进规则处理；标题之外保持原格式，时间戳不缩进。", "autoIndentJournalLines");

    displayEl.createEl("h3", { text: "布局与外观" });
    this.addToggleSetting(displayEl, "限制代码块高度", "嵌入时间轴限高 60vh 并在内部滚动。", "limitCodeBlockHeight", () => this.plugin.refreshLayout());
    this.addToggleSetting(displayEl, "日期标题紧凑横向排列", "日期标题横向排列；关闭后每个日期独占一行。", "compactDateHeading", () => this.plugin.refreshArchiveUI());
    this.addToggleSetting(displayEl, "显示卡片外边框", "显示卡片边框和阴影；关闭后仅以背景色区分。", "timeCardBorder", () => this.plugin.refreshArchiveUI());

    displayEl.createEl("h3", { text: "移动端" });
    this.addToggleSetting(displayEl, "在侧边栏打开时间轴", "在移动端侧边栏打开时间轴；关闭则在主工作区打开。", "mobileTimelineInSidebar", () => {
      this.app.workspace.getLeavesOfType(VIEW_TYPE).forEach((leaf) => leaf.detach());
    });

    new Setting(filtersEl).setName("筛选抽屉默认状态").setDesc("设置筛选抽屉的初始状态；嵌入式代码块默认以迷你状态显示。")
      .addDropdown((d) => d.addOption("full", "展开（完整工具栏）").addOption("mini", "迷你（小圆角图标）")
        .setValue(this.plugin.settings.drawerDefaultState).onChange(async (v) => {
          this.plugin.settings.drawerDefaultState = v === "mini" ? "mini" : "full";
          await this.plugin.saveSettings();
        }));

    filtersEl.createEl("h3", { text: "快捷筛选" });
    const qCount = () => (this.plugin.settings.quickFilters || []).length;
    const qHeader = new Setting(filtersEl).setName(`已设置 ${qCount()} 个快捷筛选项`).setDesc("配置名称和搜索内容，匹配正文及链接目标。");
    const qDetails = filtersEl.createEl("details", { cls: "journal-settings-quick-details" });
    const qSummary = qDetails.createEl("summary", { text: `查看已设置快捷筛选项（${qCount()}）` });
    const updateQHeader = () => {
      qHeader.setName(`已设置 ${qCount()} 个快捷筛选项`);
      qSummary.setText(`查看已设置快捷筛选项（${qCount()}）`);
    };
    const qRowsEl = qDetails.createDiv({ cls: "journal-settings-quick-filter-list" });
    this.renderQuickFilterRows(qRowsEl, updateQHeader);
    new Setting(qDetails).addButton((b) => b.setButtonText("添加快捷筛选").setCta().onClick(async () => {
      this.plugin.settings.quickFilters.push({ name: "", query: "" });
      await this.saveAndRefreshQuickFilters(qRowsEl, updateQHeader);
    }));

    filtersEl.createEl("h3", { text: "置顶" });
    const pinned = this.plugin.settings.pinnedFilters || [];
    if (!pinned.length) {
      filtersEl.createEl("p", { cls: "setting-item-description", text: "暂无置顶目标。可在时间轴「⋯ 更多」菜单中置顶当前筛选。" });
    } else {
      const header = new Setting(filtersEl).setName(`已置顶 ${pinned.length} 个目标`).setDesc("点击 × 取消置顶。").addButton((b) =>
        b.setButtonText("清除全部").setWarning().onClick(async () => {
          if (!window.confirm("确定要清除所有置顶吗？")) return;
          this.plugin.settings.pinnedFilters = [];
          await this.plugin.saveSettings();
          this.plugin.refreshArchiveUI();
          this.display();
        })
      );
      const details = filtersEl.createEl("details", { cls: "journal-settings-pinned-details" });
      const summary = details.createEl("summary", { text: `查看已置顶目标（${pinned.length}）` });
      this.renderChipList(details, pinned, (t) => this.plugin.togglePinnedFilter(t), (count) => {
        if (count > 0) { header.setName(`已置顶 ${count} 个目标`); summary.setText(`查看已置顶目标（${count}）`); }
        else { details.remove(); header.settingEl.remove(); }
      });
    }

    filtersEl.createEl("h3", { text: "归档" });
    this.addToggleSetting(filtersEl, "启用归档功能", "可从「⋯ 更多」归档目标；归档后仅从筛选下拉框隐藏。", "archiveEnabled", () => {
      this.plugin.refreshArchiveUI();
      this.display();
    });
    if (this.plugin.settings.archiveEnabled) {
      const archived = this.plugin.settings.archivedFilters || [];
      const emptyDesc = "暂无归档目标。可在「⋯ 更多」菜单中归档当前筛选。";
      const fmtDesc = (n) => (n ? `已归档 ${n} 个目标。展开列表可取消归档。` : emptyDesc);
      const archiveSetting = new Setting(filtersEl).setName("管理归档").setDesc(fmtDesc(archived.length)).addButton((b) =>
        b.setButtonText("打开管理列表…").setCta().onClick(() =>
          new ArchiveSelectModal(this.app, this.plugin, () => { this.plugin.refreshArchiveUI(); this.display(); }).open()
        )
      );
      if (archived.length) {
        archiveSetting.addButton((b) => b.setButtonText("清除全部").setWarning().onClick(async () => {
          if (!window.confirm("确定要清除所有归档吗？所有目标将重新出现在下拉框中。")) return;
          this.plugin.settings.archivedFilters = [];
          await this.plugin.saveSettings();
          this.plugin.refreshArchiveUI();
          this.display();
        }));
        const details = filtersEl.createEl("details", { cls: "journal-settings-archive-details" });
        const summary = details.createEl("summary", { text: `查看已归档目标（${archived.length}）` });
        this.renderChipList(details, archived, (t) => this.plugin.toggleArchivedFilter(t), (count) => {
          if (count) summary.setText(`查看已归档目标（${count}）`);
          else details.remove();
          archiveSetting.setDesc(fmtDesc(count));
        });
      }
    }

    exportEl.createEl("h3", { text: "导出" });
    new Setting(exportEl).setName("导出文件夹").setDesc("导出时间轴文件的保存目录。留空则使用“日记”核心插件配置的文件夹。")
      .addText((t) => t.setPlaceholder("日记/导出").setValue(this.plugin.settings.exportFolder || "").onChange(async (v) => {
        this.plugin.settings.exportFolder = v.trim();
        await this.plugin.saveSettings();
      }));
    new Setting(exportEl).setName("文件名模板").setDesc("支持：{{title}} {{date}} {{time}} {{datetime}} {{year}} {{month}} {{day}} {{count}} {{folder}} {{filter}}")
      .addText((t) => t.setPlaceholder("{{title}}-{{datetime}}").setValue(this.plugin.settings.exportNameTemplate || "").onChange(async (v) => {
        this.plugin.settings.exportNameTemplate = v.trim();
        await this.plugin.saveSettings();
      }));

    exportEl.createEl("h3", { text: "反馈" });
    new Setting(exportEl).setName("联系作者").setDesc("邮箱：3616923445@qq.com；QQ：3616923445");

    requestAnimationFrame(() => {
      for (let i = scrollPositions.length - 1; i >= 0; i--) {
        const [el, top] = scrollPositions[i];
        if (el.isConnected) el.scrollTop = top;
      }
      if (window.scrollY !== windowScrollY) window.scrollTo(window.scrollX, windowScrollY);
    });
  }
}

// ==================== 6. 插件主类 ====================
class JournalFlowPlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    this.fileCache = new Map();
    this.lastKnownEntries = [];
    this.renderers = new Set();
    this._activateViewPromise = null;
    this.startupViewPromise = Promise.resolve();
    this._allowTimestampMutation = 0;
    this._suppressKeyboardUntil = 0;
    this._autoIndentGuardUntil = 0;
    this._quickCaptureIndentSnapshots = new Map();
    this._quickCaptureIndentQueues = new Map();
    this._todayDailyNoteCreationPromise = null;

    const ctx = this.getDailyNoteContext();
    const todayNote = ctx ? this.getTodayDailyNote(ctx) : null;
    if (todayNote) {
      try { this._quickCaptureIndentSnapshots.set(todayNote.path, await this.app.vault.read(todayNote)); }
      catch (err) { reportError("failed to read today's daily note for quick capture indentation", err, null); }
    }

    this.registerEditorExtension(createTimestampProtection(this));
    this.registerMarkdownPostProcessor((el) => highlightTimestampsInReadingView(el));
    this.registerDomEvent(document, "keydown", (e) => {
      if (e.key === "Escape" || e.key === "GoBack" || e.key === "BrowserBack") this.suppressKeyboardFor(600);
      if ((e.key === "Enter" || e.keyCode === 13) && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        applyJournalEnterIndent(this, e);
      }
    }, true);
    this.registerDomEvent(document, "beforeinput", (e) => {
      if (e.inputType === "insertParagraph" || e.inputType === "insertLineBreak") applyJournalEnterIndent(this, e);
    }, true);
    this.registerDomEvent(document, "paste", (e) => handleAutoIndentPaste(this, e), true);
    this.registerDomEvent(document, "focusout", (e) => {
      if (Platform.isMobile && e.target instanceof HTMLElement && e.target.closest(".cm-editor")) this.suppressKeyboardFor(550);
    }, true);

    this.registerEvent(this.app.vault.on("create", (file) => {
      if (!this.isTodayDailyNoteFile(file)) return;
      if (!this._quickCaptureIndentSnapshots.has(file.path)) this._quickCaptureIndentSnapshots.set(file.path, "");
      this.queueQuickCaptureIndent(file);
    }));
    this.registerEvent(this.app.vault.on("modify", (file) => this.queueQuickCaptureIndent(file)));
    this.registerEvent(this.app.vault.on("delete", (file) => {
      this.fileCache.delete(file.path);
      this._quickCaptureIndentSnapshots.delete(file.path);
      this._quickCaptureIndentQueues.delete(file.path);
    }));
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
      this.fileCache.delete(oldPath); this.fileCache.delete(file.path);
      this._quickCaptureIndentSnapshots.delete(oldPath); this._quickCaptureIndentSnapshots.delete(file.path);
      if (file instanceof TFile) {
        this.updatePinnedFiltersForRename(file, oldPath).catch((err) => reportError("update pinned filters after rename failed", err, "重命名后更新置顶失败"));
      }
    }));

    const addCopyMdLink = (menu, file) => {
      if (file instanceof TFile && file.extension?.toLowerCase() === "md") {
        menu.addItem((item) => item.setTitle("复制为 MD 链接").setIcon("link").onClick(() => this.copyMarkdownLink(file)));
      }
    };
    this.registerEvent(this.app.workspace.on("file-menu", (menu, file) => addCopyMdLink(menu, file)));
    this.registerEvent(this.app.workspace.on("editor-menu", (menu, _editor, view) => addCopyMdLink(menu, view?.file)));

    this.registerView(VIEW_TYPE, (leaf) => new TimelineView(leaf, this));

    this.registerMarkdownCodeBlockProcessor(CODE_BLOCK_LANG, async (source, el) => {
      el.addClass("journal-timeline-embed");
      el.parentElement?.classList.add("journal-timeline-codeblock-wrapper");
      el.parentElement?.parentElement?.classList.add("journal-timeline-codeblock-wrapper");
      const cfg = {};
      for (const line of String(source || "").split("\n")) {
        const m = line.match(/^\s*([\w-]+)\s*[=:]\s*(.*)$/);
        if (m) cfg[m[1]] = (m[2] || "").trim();
      }
      const opts = { live: false, compact: true, drawerState: cfg.drawer === "full" ? "full" : "mini" };
      if (cfg.sort === "asc" || cfg.sort === "desc") opts.sort = cfg.sort;
      if (cfg.folder) opts.folder = cfg.folder;
      if (cfg.exclude) opts.exclude = cfg.exclude.split(/[,，]/).map((v) => v.trim()).filter(Boolean);
      const start = cfg.start ? parseBlockDateTime(cfg.start) : null;
      const end = cfg.end ? parseBlockDateTime(cfg.end) : null;
      if ((cfg.start && !start) || (cfg.end && !end)) return void el.createEl("p", { text: "时间筛选格式无效，请使用 YYYY-MM-DD HH:mm:ss。" });
      if (start && end && dateTimeKey(start.date, start.time) > dateTimeKey(end.date, end.time)) {
        return void el.createEl("p", { text: "时间筛选的开始时间不能晚于结束时间。" });
      }
      if (start || end) {
        opts.timeRangeFilter = { startDate: start?.date || "", startTime: start?.time || "", endDate: end?.date || "", endTime: end?.time || "" };
      }
      const renderer = new TimelineRenderer(this, el, opts);
      try { await renderer.mount(); }
      catch (err) { reportError("embed render failed", err, null); el.createEl("p", { text: "渲染失败：" + errorMessage(err) }); return; }
      if (cfg.filter) await renderer.applyExternalFilter(cfg.filter === "无链接" || cfg.filter === "unlinked" ? UNLINKED_FILTER : cfg.filter);
    });

    this.registerObsidianProtocolHandler(PROTOCOL_ACTION, (params) => { void this.handleTimelineProtocol(params); });

    const requireMdView = () => {
      const view = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (!view) new Notice("请在 Markdown 笔记中使用此命令");
      return view;
    };
    const runInsertCard = () => this.insertTimeBlockWithActiveFilter().catch((err) => reportError("insert with filter failed", err, "插入失败"));

    this.addCommand({ id: "open-journal-timeline-view", name: "打开时间轴视图", callback: () => this.activateView() });
    this.addCommand({
      id: "copy-as-obsidian-link", name: "复制为 MD 链接",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!(file instanceof TFile && file.extension?.toLowerCase() === "md")) return false;
        if (!checking) this.copyMarkdownLink(file);
        return true;
      }
    });
    this.addCommand({
      id: "insert-filter-link", name: "插入筛选链接",
      callback: () => { const v = requireMdView(); if (v) new InsertFilterLinkModal(this.app, this, (md) => v.editor.replaceSelection(md)).open(); }
    });
    this.addCommand({
      id: "insert-time-filter-code", name: "插入筛选代码",
      callback: () => { const v = requireMdView(); if (v) { v.editor.replaceSelection("```" + CODE_BLOCK_LANG + "\nstart: \nend: \n```"); new Notice("已插入筛选代码"); } }
    });
    this.addCommand({ id: "insert-timestamp-with-filter", name: "插入时间卡片", icon: "calendar-plus", callback: runInsertCard });

    this.addRibbonIcon("git-branch", "时间轴视图", () => this.activateView());
    this.addRibbonIcon("calendar-plus", "插入时间卡片", runInsertCard);
    this.addSettingTab(new JournalFlowSettingTab(this.app, this));

    this.app.workspace.onLayoutReady(() => {
      void this.prepareTodayDailyNoteAtStartup();
      if (this.settings.autoOpenOnStartup) {
        this.startupViewPromise = this.activateView().catch((err) => { reportError("auto open failed", err, null); return null; });
      }
    });
  }

  onunload() {
    this.app.workspace.detachLeavesOfType(VIEW_TYPE);
    this.fileCache?.clear();
    this.renderers?.clear();
  }

  async runWithAllowedTimestampMutation(task) {
    this._allowTimestampMutation++;
    try { return await task(); }
    finally { this._allowTimestampMutation = Math.max(0, this._allowTimestampMutation - 1); }
  }

  suppressKeyboardFor(duration) {
    this._suppressKeyboardUntil = Math.max(this._suppressKeyboardUntil, Date.now() + duration);
  }

  async loadSettings() {
    const loaded = (await this.loadData()) || {};
    this.settings = {};
    for (const k of Object.keys(DEFAULT_SETTINGS)) {
      this.settings[k] = Object.prototype.hasOwnProperty.call(loaded, k) ? loaded[k] : DEFAULT_SETTINGS[k];
    }
    for (const k of [
      "autoIndentJournalLines", "journalFlowReadonlyTimestamps", "limitCodeBlockHeight",
      "archiveEnabled", "autoOpenOnStartup", "mobileTimelineInSidebar", "compactDateHeading", "timeCardBorder"
    ]) this.settings[k] = !!this.settings[k];

    if (!["heading_start", "heading_end"].includes(this.settings.timeBlockInsertPosition)) {
      this.settings.timeBlockInsertPosition = DEFAULT_SETTINGS.timeBlockInsertPosition;
    }
    const days = Number(this.settings.timelineRecentDays);
    this.settings.timelineRecentDays = days === 0 || HISTORY_DAYS_OPTIONS.includes(days) ? days : DEFAULT_SETTINGS.timelineRecentDays;
    this.settings.pinnedFilters = Array.isArray(this.settings.pinnedFilters) ? [...new Set(this.settings.pinnedFilters.filter(Boolean))] : [];
    this.settings.quickFilters = Array.isArray(this.settings.quickFilters)
      ? this.settings.quickFilters.filter((f) => f && typeof f === "object").map((f) => ({
          name: typeof f.name === "string" ? f.name : "",
          query: typeof f.query === "string" ? f.query : ""
        }))
      : [];
    this.settings.archivedFilters = Array.isArray(this.settings.archivedFilters) ? [...new Set(this.settings.archivedFilters.filter(Boolean))] : [];
    if (!["full", "mini"].includes(this.settings.drawerDefaultState)) this.settings.drawerDefaultState = "full";
    if (!["asc", "desc"].includes(this.settings.sortOrder)) this.settings.sortOrder = "desc";
  }

  saveSettings() { return this.saveData(this.settings); }

  getDailyNotesFolder() {
    return stripSlashes(this.app.internalPlugins?.getPluginById?.("daily-notes")?.instance?.options?.folder) || null;
  }

  getDailyNoteContext() {
    const dailyPlugin = this.app.internalPlugins?.getPluginById?.("daily-notes");
    if (!dailyPlugin?.enabled) return null;
    const format = dailyPlugin.instance?.getFormat?.() || dailyPlugin.instance?.options?.format || "YYYY-MM-DD";
    return { dailyPlugin, format, expectedName: moment().format(format), folder: this.getDailyNotesFolder() };
  }

  getTodayDailyNotePath(ctx) { return `${ctx.folder ? ctx.folder + "/" : ""}${ctx.expectedName}.md`; }

  getTodayDailyNote(ctx) {
    const file = this.app.vault.getAbstractFileByPath(this.getTodayDailyNotePath(ctx));
    return file instanceof TFile ? file : null;
  }

  async ensureFolder(folderPath) {
    const folder = stripSlashes(folderPath);
    if (!folder) return;
    let cur = "";
    for (const seg of folder.split("/")) {
      if (!seg) continue;
      cur = cur ? `${cur}/${seg}` : seg;
      if (this.app.vault.getAbstractFileByPath(cur) instanceof TFolder) continue;
      if (typeof this.app.vault.createFolder === "function") {
        await this.app.vault.createFolder(cur).catch((err) => { if (!this.app.vault.getAbstractFileByPath(cur)) throw err; });
      } else if (typeof this.app.vault.adapter?.mkdir === "function") {
        await this.app.vault.adapter.mkdir(cur);
      }
    }
  }

  getDailyTemplateFile(ctx) {
    const opts = ctx.dailyPlugin.instance?.options || {};
    const candidates = [opts.template, opts.templatePath, opts.templateFile, ctx.dailyPlugin.instance?.getTemplate?.(), ctx.dailyPlugin.instance?.template]
      .filter((v) => (typeof v === "string" && v.trim()) || v instanceof TFile);
    const fileCandidate = candidates.find((v) => v instanceof TFile);
    if (fileCandidate) return fileCandidate;

    const tplOpts = this.app.internalPlugins?.getPluginById?.("templates")?.instance?.options
      || this.app.internalPlugins?.getPluginById?.("templates")?.instance?.settings || {};
    const tplFolder = stripSlashes(tplOpts.folder || tplOpts.templates_folder || tplOpts.templateFolder || "");
    for (const raw of candidates) {
      const c = stripSlashes(raw);
      const paths = c.endsWith(".md") ? [c] : [`${c}.md`, c];
      if (tplFolder) paths.unshift(`${tplFolder}/${c}${c.endsWith(".md") ? "" : ".md"}`);
      for (const p of paths) {
        const f = this.app.vault.getAbstractFileByPath(p);
        if (f instanceof TFile) return f;
      }
    }
    return null;
  }

  renderCoreTemplate(template, ctx) {
    const date = moment();
    return template
      .replace(/\{\{\s*title\s*\}\}/gi, ctx.expectedName)
      .replace(/\{\{\s*date\s*:\s*([^}]+)\}\}/gi, (_m, fmt) => date.format(String(fmt).trim()))
      .replace(/\{\{\s*time\s*:\s*([^}]+)\}\}/gi, (_m, fmt) => date.format(String(fmt).trim()))
      .replace(/\{\{\s*date\s*\}\}/gi, date.format(ctx.format || "YYYY-MM-DD"))
      .replace(/\{\{\s*time\s*\}\}/gi, date.format("HH:mm"));
  }

  async applyDailyTemplate(file, ctx) {
    const templateFile = this.getDailyTemplateFile(ctx);
    if (!templateFile) return false;
    const template = await this.app.vault.read(templateFile).catch((err) => { reportError("failed to read daily note template", err, null); return null; });
    if (typeof template !== "string") return false;

    let rendered = this.renderCoreTemplate(template, ctx);
    const templater = this.app.plugins?.plugins?.["templater-obsidian"]?.templater;
    if (typeof templater?.create_running_config === "function" && typeof templater?.parse_template === "function") {
      try { rendered = await templater.parse_template(templater.create_running_config(templateFile, file, 2), template); }
      catch (err) { reportError("Templater template parsing failed; used core template variables", err, null); }
    }
    await this.app.vault.modify(file, rendered);
    await this.waitForTemplateSettled(file);
    return true;
  }

  async ensureTodayDailyNoteExists() {
    const ctx = this.getDailyNoteContext();
    if (!ctx) return null;
    if (this._todayDailyNoteCreationPromise) return this._todayDailyNoteCreationPromise;
    const existing = this.getTodayDailyNote(ctx);
    if (existing) return { file: existing, createdToday: false };

    this._todayDailyNoteCreationPromise = (async () => {
      await this.ensureFolder(ctx.folder);
      const file = await this.app.vault.create(this.getTodayDailyNotePath(ctx), "");
      if (!(file instanceof TFile)) throw new Error("无法创建今日日记");
      return { file, createdToday: true };
    })().finally(() => { this._todayDailyNoteCreationPromise = null; });
    return this._todayDailyNoteCreationPromise;
  }

  async prepareTodayDailyNoteAtStartup() {
    const ctx = this.getDailyNoteContext();
    if (!ctx) return null;
    try {
      const note = await this.ensureTodayDailyNoteExists();
      if (!note?.createdToday) return note;
      await this.applyDailyTemplate(note.file, ctx);
      const content = await this.app.vault.read(note.file).catch(() => null);
      if (typeof content === "string") this._quickCaptureIndentSnapshots.set(note.file.path, content);
      return note;
    } catch (err) { reportError("failed to prepare today's daily note at startup", err, null); return null; }
  }

  isInJournalFolder(path) {
    const folder = this.getDailyNotesFolder();
    return folder ? path.startsWith(`${folder}/`) : false;
  }

  isTodayDailyNoteFile(file) {
    if (!(file instanceof TFile) || file.extension?.toLowerCase() !== "md") return false;
    const ctx = this.getDailyNoteContext();
    return !!ctx && file.path === this.getTodayDailyNotePath(ctx);
  }

  queueQuickCaptureIndent(file) {
    if (!this.isTodayDailyNoteFile(file)) return;
    const path = file.path;
    const task = (this._quickCaptureIndentQueues.get(path) || Promise.resolve())
      .then(() => this.indentQuickCaptureAppend(file))
      .catch((err) => reportError("quick capture indent failed", err, null))
      .finally(() => { if (this._quickCaptureIndentQueues.get(path) === task) this._quickCaptureIndentQueues.delete(path); });
    this._quickCaptureIndentQueues.set(path, task);
  }

  async indentQuickCaptureAppend(file) {
    const path = file.path;
    const prev = this._quickCaptureIndentSnapshots.get(path);
    const cur = await this.app.vault.read(file);
    if (typeof prev !== "string" || !cur.startsWith(prev) || !this.settings.autoIndentJournalLines) {
      this._quickCaptureIndentSnapshots.set(path, cur);
      return;
    }
    const prevLines = splitLines(prev).length - 1;
    if (!isLineInConfiguredHeadingSection(splitLines(cur), prevLines, this.settings.timelineReadHeading)) {
      this._quickCaptureIndentSnapshots.set(path, cur);
      return;
    }
    const suffix = cur.slice(prev.length);
    if (indentQuickCaptureBody(suffix) === suffix) { this._quickCaptureIndentSnapshots.set(path, cur); return; }

    let next = cur;
    await this.app.vault.process(file, (content) => {
      next = content.startsWith(prev) ? prev + indentQuickCaptureBody(content.slice(prev.length)) : content;
      return next;
    });
    this._quickCaptureIndentSnapshots.set(path, next);
  }

  async ensureSourceMode(leaf) {
    const view = leaf?.view;
    if (!(view instanceof MarkdownView)) return null;
    if (view.getMode() !== "source") {
      const st = leaf.getViewState();
      await leaf.setViewState({ ...st, state: { ...(st.state || {}), mode: "source" } });
      await nextFrame();
    }
    if (!view.editor) await sleep(60);
    return view.editor || null;
  }

  async reloadSettingsAndRefresh() {
    await this.loadSettings();
    this.fileCache.clear();
    this.refreshLayout();
    await Promise.all([...this.renderers].map((r) => r.render(true)));
  }

  async refreshTimelineSourceSettings() {
    this.fileCache.clear();
    await Promise.all([...this.renderers].map((r) => r.render(true)));
  }

  refreshLayout() {
    for (const r of [...this.renderers]) {
      try { r.refreshLayout?.(); } catch (err) { reportError("refresh layout failed", err, null); }
    }
  }

  refreshArchiveUI() {
    for (const r of [...this.renderers]) {
      try { r._lastTargetsKey = null; r.updateFilterOptions(); r.renderView(); }
      catch (err) { reportError("refresh archive UI failed", err, null); }
    }
  }

  refreshQuickFiltersUI() {
    const available = new Set((this.settings.quickFilters || []).filter((f) => typeof f?.query === "string" && f.query.trim()).map((f) => f.query.trim()));
    for (const r of [...this.renderers]) {
      try {
        const remaining = r._quickFilterQueries.filter((q) => available.has(q));
        if (remaining.length !== r._quickFilterQueries.length) { r._quickFilterQueries = remaining; r.renderView(); }
        else r.renderQuickFilters();
      } catch (err) { reportError("refresh quick filters failed", err, null); }
    }
  }

  sortEntries(entries, order) {
    const dir = order === "desc" ? -1 : 1;
    return entries.sort((a, b) =>
      a.date !== b.date ? (a.date < b.date ? -dir : dir) :
      a.time !== b.time ? (a.time < b.time ? -dir : dir) :
      a.sourcePath !== b.sourcePath ? (a.sourcePath < b.sourcePath ? -1 : 1) :
      (a.line || 0) - (b.line || 0)
    );
  }

  collectAllTargetsFromViews() {
    const targets = new Set();
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      if (leaf.view instanceof TimelineView && leaf.view.renderer) leaf.view.renderer._allTargets.forEach((t) => targets.add(t));
    }
    if (!targets.size && this.lastKnownEntries.length) {
      for (const e of this.lastKnownEntries) e.linkTargets?.forEach((t) => targets.add(t));
    }
    return [...targets].sort((a, b) => a.localeCompare(b, "zh"));
  }

  _syncPinArchiveLists(pinned, archived) {
    const nextArchived = [...new Set((archived || []).filter(Boolean))];
    const archivedSet = new Set(nextArchived);
    this.settings.pinnedFilters = [...new Set((pinned || []).filter((t) => t && !archivedSet.has(t)))];
    this.settings.archivedFilters = nextArchived;
  }

  async togglePinnedFilter(target) {
    const pinned = [...(this.settings.pinnedFilters || [])];
    const archived = [...(this.settings.archivedFilters || [])];
    const idx = pinned.indexOf(target);
    if (idx >= 0) pinned.splice(idx, 1);
    else { pinned.push(target); const ai = archived.indexOf(target); if (ai >= 0) archived.splice(ai, 1); }
    this._syncPinArchiveLists(pinned, archived);
    await this.saveSettings();
  }

  async toggleArchivedFilter(target) {
    const archived = [...(this.settings.archivedFilters || [])];
    const idx = archived.indexOf(target);
    if (idx >= 0) archived.splice(idx, 1);
    else archived.push(target);
    this._syncPinArchiveLists(this.settings.pinnedFilters, archived);
    await this.saveSettings();
    this.refreshArchiveUI();
  }

  async updatePinnedFiltersForRename(file, oldPath) {
    const oldName = oldPath.split("/").pop() || "";
    const oldBase = oldName.replace(/\.[^.]+$/, "");
    const hasDup = this.app.vault.getFiles().some((c) => c.path !== file.path && c.basename === oldBase);
    const exact = new Map([[oldPath, file.path]]);
    const oldNoExt = oldPath.replace(/\.[^/.]+$/, "");
    if (oldNoExt !== oldBase) exact.set(oldNoExt, file.path.replace(/\.[^/.]+$/, ""));
    const names = new Map([[oldName, file.name], [oldBase, file.basename]]);
    const pinned = this.settings.pinnedFilters || [];
    const next = [...new Set(pinned.map((t) => exact.get(t) ?? (!hasDup ? names.get(t) : undefined) ?? t))];
    if (next.length === pinned.length && next.every((t, i) => t === pinned[i])) return;
    this.settings.pinnedFilters = next;
    await this.saveSettings();
    this.refreshArchiveUI();
  }

  activateView() {
    if (this._activateViewPromise) return this._activateViewPromise;
    this._activateViewPromise = this.openTimelineView().finally(() => { this._activateViewPromise = null; });
    return this._activateViewPromise;
  }

  async openTimelineView() {
    const { workspace } = this.app;
    const existing = workspace.getLeavesOfType(VIEW_TYPE);
    let leaf;
    if (Platform.isMobile && this.settings.mobileTimelineInSidebar) {
      leaf = workspace.getLeftLeaf(false) || existing[0] || workspace.getLeftLeaf(true);
      if (!leaf) throw new Error("无法创建移动端时间轴侧边栏");
      existing.forEach((l) => { if (l !== leaf) l.detach(); });
    } else {
      leaf = existing[0] || workspace.getLeaf("tab") || workspace.getLeaf(true);
    }
    if (!(Platform.isMobile && this.settings.mobileTimelineInSidebar) || !existing.includes(leaf)) {
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    workspace.revealLeaf(leaf);
    return leaf;
  }

  getActiveFilterTarget() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      if (leaf.view instanceof TimelineView && leaf.view.renderer?.filterEl) return leaf.view.renderer.filterEl.value || "";
    }
    for (const r of this.renderers) if (r.filterEl && r.containerEl?.isConnected) return r.filterEl.value || "";
    return "";
  }

  async insertTimeBlockWithActiveFilter() {
    const target = this.getActiveFilterTarget();
    await this.insertTimeBlock(target && target !== UNLINKED_FILTER ? `[[${target}]]` : "");
  }

  formatInsertedTimeBlock(header, body) {
    const indent = !!this.settings.autoIndentJournalLines;
    const formatted = splitLines(body).map((l) => (indent ? `    ${l.replace(/^[ \t]+/, "")}` : l)).join("\n");
    return `${header}${formatted ? `\n${formatted}` : "\n"}`;
  }

  getTimeBlockInsertion(editor, text) {
    const lineCount = editor.lineCount();
    const lines = getEditorLines(editor);
    const sec = findConfiguredHeadingSection(lines, this.settings.timelineReadHeading);
    if (!sec) return null;
    if (this.settings.timeBlockInsertPosition === "heading_start" && sec.headingLine + 1 < lineCount) {
      const pos = { line: sec.headingLine + 1, ch: 0 };
      return { position: pos, insertion: `${text}\n`, cursorOffset: editor.posToOffset(pos) + text.length };
    }
    let anchor = sec.headingLine;
    if (this.settings.timeBlockInsertPosition !== "heading_start") {
      anchor = sec.endLine - 1;
      while (anchor > sec.headingLine && !lines[anchor].trim()) anchor--;
      anchor = Math.max(anchor, sec.headingLine);
    }
    const pos = { line: anchor, ch: (editor.getLine(anchor) || "").length };
    const insertion = `\n${text}`;
    return { position: pos, insertion, cursorOffset: editor.posToOffset(pos) + insertion.length };
  }

  async insertTimeBlock(extra) {
    await this.startupViewPromise;
    const daily = await this.openTodayDailyNote();
    if (!daily) return;
    const { editor, leaf } = daily;
    if (!editor) return void new Notice("未能获取今日日记编辑器，未写入任何笔记");
    const text = this.formatInsertedTimeBlock(`- ${moment().format("HH:mm:ss")}`, extra || "");
    const placement = this.getTimeBlockInsertion(editor, text);
    if (!placement) return void new Notice(`未找到读取标题“${this.settings.timelineReadHeading}”，未插入时间卡片`);

    const prev = editor.getValue();
    await this.runWithAllowedTimestampMutation(() => editor.replaceRange(placement.insertion, placement.position));
    if (editor.getValue() === prev) throw new Error("编辑器未接受插入内容（可能被只读保护拦截）");
    this._quickCaptureIndentSnapshots.set(daily.file.path, editor.getValue());
    try {
      this._suppressKeyboardUntil = 0;
      await this.focusEditorAt(editor, editor.offsetToPos(placement.cursorOffset), leaf, { focusForInput: true });
    } catch (err) {
      reportError("timestamp inserted but focus failed", err, null);
      new Notice("时间卡片已写入，但无法定位光标：" + errorMessage(err));
    }
  }

  async waitForTemplateSettled(file, maxWaitMs = 1500) {
    const start = Date.now();
    let last = await this.app.vault.cachedRead(file).catch(() => "");
    let stable = 0;
    while (Date.now() - start < maxWaitMs) {
      await sleep(120);
      const cur = await this.app.vault.cachedRead(file).catch(() => last);
      if (cur === last) { if (++stable >= 2 && (cur.length > 0 || Date.now() - start >= 480)) return cur; }
      else { last = cur; stable = 0; }
    }
    return last;
  }

  async openTodayDailyNote() {
    const ctx = this.getDailyNoteContext();
    if (!ctx) { new Notice("无法打开今日日记：请启用“日记”核心插件，未写入其他笔记"); return false; }
    let dailyNote;
    try { dailyNote = await this.ensureTodayDailyNoteExists(); }
    catch (err) { reportError("failed to create today's daily note", err, "创建今日日记失败"); return false; }
    const file = dailyNote?.file;
    if (!(file instanceof TFile)) { new Notice("无法定位或创建今日日记"); return false; }
    this._suppressKeyboardUntil = 0;
    const leaf = await this.openFileInWorkspace(file, undefined, true, false);
    if (!(leaf?.view instanceof MarkdownView)) { new Notice("今日日记已打开，但未获取到 Markdown 编辑器，未写入其他笔记"); return false; }
    const editor = await this.ensureSourceMode(leaf);
    if (!editor) { new Notice("今日日记已打开，但未获取到编辑器，未写入其他笔记"); return false; }
    if (dailyNote.createdToday) {
      await this.app.workspace.setActiveLeaf(leaf, { focus: false });
      await this.applyDailyTemplate(file, ctx);
      const latest = await this.app.vault.read(file).catch(() => null);
      if (typeof latest === "string" && editor.getValue() !== latest) {
        await this.runWithAllowedTimestampMutation(() => editor.setValue(latest));
      }
    }
    return { file, leaf, editor };
  }

  async focusEditorAt(editor, cursor, leaf, options = {}) {
    const { focusForInput = false, requireTodayDailyNote = true } = options;
    let targetEditor = editor;
    const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
    let targetFile = leaf?.view?.file instanceof TFile ? leaf.view.file : (activeView?.editor === editor && activeView.file instanceof TFile ? activeView.file : null);

    if (leaf) {
      await this.app.workspace.revealLeaf(leaf);
      if (!Platform.isMobile && focusForInput && this.isTodayDailyNoteFile(targetFile)) await this.app.workspace.setActiveLeaf(leaf, { focus: true });
      await nextFrame();
      const view = leaf.view;
      if (!(view instanceof MarkdownView) || !view.editor) throw new Error("目标日记编辑器不可用");
      targetEditor = view.editor;
      if (view.file instanceof TFile) targetFile = view.file;
    }

    targetEditor.setCursor(cursor);
    targetEditor.scrollIntoView({ from: cursor, to: cursor }, true);

    const allowed = !requireTodayDailyNote || this.isTodayDailyNoteFile(targetFile);
    const suppressed = Platform.isMobile && Date.now() < this._suppressKeyboardUntil;
    if (focusForInput && allowed && !suppressed) {
      targetEditor.focus();
      const cmDom = Platform.isMobile ? targetEditor.cm?.contentDOM : null;
      if (cmDom && document.activeElement !== cmDom) cmDom.focus({ preventScroll: true });
    }
  }

  async openFileInWorkspace(file, eState, preferActive = true, suppressKeyboard = Platform.isMobile) {
    const { workspace } = this.app;
    const activeMdView = workspace.getActiveViewOfType(MarkdownView);
    const activeLeaf = activeMdView?.leaf || workspace.getMostRecentLeaf?.() || null;
    const rootLeaves = [];
    if (Platform.isMobile) workspace.iterateRootLeaves((l) => rootLeaves.push(l));
    const isRoot = (l) => !Platform.isMobile || rootLeaves.length === 0 || rootLeaves.includes(l);

    let targetLeaf = null;
    if (preferActive && activeLeaf?.view?.file?.path === file.path && isRoot(activeLeaf)) targetLeaf = activeLeaf;
    workspace.iterateAllLeaves((l) => { if (!targetLeaf && l.view?.file?.path === file.path && isRoot(l)) targetLeaf = l; });
    if (!targetLeaf && activeLeaf?.view?.getViewType?.() === "markdown" && isRoot(activeLeaf)) targetLeaf = activeLeaf;
    if (!targetLeaf && Platform.isMobile) targetLeaf = rootLeaves.find((l) => l.view?.getViewType?.() === "markdown") || null;
    if (!targetLeaf) targetLeaf = (Platform.isMobile ? rootLeaves[0] : null) || workspace.getLeaf("tab") || workspace.getLeaf(true);

    if (Platform.isMobile && suppressKeyboard) this.suppressKeyboardFor(750);
    await targetLeaf.openFile(file, { eState });
    await workspace.revealLeaf(targetLeaf);
    if (!Platform.isMobile) await workspace.setActiveLeaf(targetLeaf, { focus: false });
    else if (suppressKeyboard) this.suppressKeyboardFor(750);
    return targetLeaf;
  }

  buildObsidianFileUrl(filePath) {
    const path = filePath.replace(/\.md$/i, "");
    return `obsidian://open?vault=${encodeURIComponent(this.app.vault.getName())}&file=${encodeURIComponent(path)}`;
  }

  copyMarkdownLink(file) {
    const url = escapeMarkdownLinkUrl(this.buildObsidianFileUrl(file.path));
    return this.writeClipboard(`[${escapeMarkdownLinkText(file.basename)}](${url})`, "已复制 MD 链接");
  }

  async writeClipboard(text, successMsg) {
    try { await navigator.clipboard.writeText(text); new Notice(successMsg); }
    catch (err) { reportError("复制失败", err, "复制失败"); }
  }

  async runInTimelineView(action, errorContext, noticePrefix) {
    try {
      const leaf = await this.activateView();
      if (leaf?.view instanceof TimelineView && leaf.view.renderer) await action(leaf.view.renderer);
    } catch (err) { reportError(errorContext, err, noticePrefix); }
  }

  async handleTimelineProtocol(params) {
    if (params?.jump === "filter-time") {
      const date = typeof params.date === "string" ? params.date : "";
      const time = typeof params.time === "string" ? params.time : "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}:\d{2}$/.test(time)) return new Notice("时间筛选链接无效或缺少精确时间");
      return this.runInTimelineView((r) => r.applyExactTimeFilter(date, time), "exact time filter protocol failed", "按时间筛选失败");
    }
    const filter = typeof params?.filter === "string" && params.filter !== "all" && params.filter !== "__all__" ? params.filter : "";
    return this.runInTimelineView((r) => r.applyExternalFilter(filter), "protocol handler failed", "打开时间轴失败");
  }
}

module.exports = JournalFlowPlugin;
