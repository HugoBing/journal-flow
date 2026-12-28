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
function stripSlashes(value) {
  return typeof value === "string" ? value.replace(/^\/+|\/+$/g, "") : "";
}

function errorMessage(error) {
  return error?.message ? error.message : String(error);
}

function reportError(prefix, error, noticePrefix) {
  console.error(`[journal-flow] ${prefix}`, error);
  if (noticePrefix !== null) new Notice(`${noticePrefix || prefix}：${errorMessage(error)}`);
}

function filterLabel(value) {
  if (!value) return "全部";
  return value === UNLINKED_FILTER ? "无链接" : value;
}

function setTaskLineChecked(line, checked) {
  return line.replace(TASK_LINE_RE, (_f, pre, _st, suf) => pre + (checked ? "x" : " ") + suf);
}

function normalizeTimelineContinuation(line) {
  const indentation = line.match(/^[ \t]*/)?.[0] || "";
  if (!indentation) return line;
  let column = 0;
  for (const ch of indentation) {
    column += ch === "\t" ? 4 - (column % 4) : 1;
  }
  return column < 4 ? line : " ".repeat(column - 4) + line.slice(indentation.length);
}

function parseTimelineBlocks(content) {
  const lines = String(content || "").replace(/\r\n?/g, "\n").split("\n");
  const blocks = [];
  let current = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const match = line.match(/^\s*-\s*(\d{2}:\d{2}:\d{2})(.*)$/);
    if (match) {
      if (current) blocks.push(current);
      current = {
        time: match[1],
        text: (match[2] || "").replace(/^\s+/, ""),
        line: i,
        endLine: i,
        endCh: line.length
      };
      continue;
    }
    if (!current) continue;
    current.text += "\n" + normalizeTimelineContinuation(line);
    current.endLine = i;
    current.endCh = line.length;
  }
  if (current) blocks.push(current);
  return blocks;
}

function normalizeTimeInput(value) {
  const digits = String(value || "").replace(/\D/g, "").padEnd(6, "0").slice(0, 6);
  return `${digits.slice(0, 2)}:${digits.slice(2, 4)}:${digits.slice(4, 6)}`;
}

function dateTimeKey(date, time) {
  return date.replace(/-/g, "") + normalizeTimeInput(time).replace(/:/g, "");
}

function parseBlockDateTime(value) {
  const match = String(value || "").trim().match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})$/);
  if (!match || !moment(`${match[1]} ${match[2]}`, "YYYY-MM-DD HH:mm:ss", true).isValid()) return null;
  return { date: match[1], time: match[2] };
}

function escapeMarkdownLinkText(text) {
  return String(text).replace(/[\[\]\\]/g, "\\$&");
}

function escapeMarkdownLinkUrl(url) {
  return String(url).replace(/[()]/g, (ch) => (ch === "(" ? "%28" : "%29"));
}

function buildFilterMarkdownLink(filter) {
  const target = filter || "";
  const query = target ? `?filter=${encodeURIComponent(target)}` : "";
  return `[${escapeMarkdownLinkText(filterLabel(target))}](${escapeMarkdownLinkUrl(`obsidian://${PROTOCOL_ACTION}${query}`)})`;
}

function scrollLeafToLine(targetLeaf, line) {
  const view = targetLeaf?.view;
  try {
    const mode = view?.previewMode || view?.currentMode;
    if (typeof mode?.applyScroll === "function") mode.applyScroll(line);
    else targetLeaf.setEphemeralState({ line });
  } catch (_err) {
    targetLeaf.setEphemeralState({ line });
  }
}

function bindLongPress(element, onLongPress, options = {}) {
  let timer = null;
  let startX = 0;
  let startY = 0;
  let currentX = 0;
  let currentY = 0;
  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  element.addEventListener("pointerdown", (event) => {
    options.onAnyPointerDown?.(event);
    if (event.button !== 0 || event.isPrimary === false) return;
    if (options.shouldStart && !options.shouldStart(event)) return;
    clearTimer();
    startX = currentX = event.clientX;
    startY = currentY = event.clientY;
    options.onPointerDown?.(event);
    timer = setTimeout(() => {
      timer = null;
      if (!options.isActive || options.isActive()) {
        onLongPress({ clientX: currentX, clientY: currentY });
      }
    }, LONG_PRESS_MS);
  });
  element.addEventListener("pointermove", (event) => {
    currentX = event.clientX;
    currentY = event.clientY;
    if (timer && (Math.abs(currentX - startX) > LONG_PRESS_MOVE_THRESHOLD || Math.abs(currentY - startY) > LONG_PRESS_MOVE_THRESHOLD)) {
      clearTimer();
    }
  });
  const onPointerEnd = (event) => {
    clearTimer();
    options.onEnd?.(event);
  };
  for (const evt of ["pointerup", "pointercancel", "pointerleave"]) {
    element.addEventListener(evt, onPointerEnd);
  }
}

function bindLongPressAction(element, onClick, onLongPress) {
  let resetTimer = null;
  let longPressFired = false;
  const clearResetTimer = () => {
    if (resetTimer) {
      clearTimeout(resetTimer);
      resetTimer = null;
    }
  };
  const invoke = (callback, event) => {
    try {
      const result = callback(event);
      result?.catch?.((err) => reportError("toolbar action failed", err, "操作失败"));
    } catch (error) {
      reportError("toolbar action failed", error, "操作失败");
    }
  };
  bindLongPress(element, () => {
    longPressFired = true;
    invoke(onLongPress);
  }, {
    onPointerDown: () => {
      clearResetTimer();
      longPressFired = false;
    },
    onEnd: () => {
      if (longPressFired && !resetTimer) {
        resetTimer = setTimeout(() => {
          longPressFired = false;
          resetTimer = null;
        }, 1000);
      }
    }
  });
  element.addEventListener("contextmenu", (event) => event.preventDefault());
  element.addEventListener("click", (event) => {
    if (longPressFired) {
      event.preventDefault();
      event.stopImmediatePropagation();
      longPressFired = false;
      clearResetTimer();
      return;
    }
    invoke(onClick, event);
  });
}

// ==================== 2. 编辑器高亮、只读保护、自动缩进 ====================
function createTimestampProtection(plugin) {
  const mark = Decoration.mark({
    class: "journal-flow-timestamp",
    inclusiveStart: false,
    inclusiveEnd: false
  });

  const getRanges = (doc) => {
    const lineOffsets = [];
    let cursor = 0;
    while (cursor <= doc.length) {
      const newlineIdx = doc.indexOf("\n", cursor);
      if (newlineIdx === -1) {
        lineOffsets.push({ start: cursor, end: doc.length, eolLen: 0 });
        break;
      }
      const hasCr = newlineIdx > cursor && doc[newlineIdx - 1] === "\r";
      const lineEnd = hasCr ? newlineIdx - 1 : newlineIdx;
      lineOffsets.push({ start: cursor, end: lineEnd, eolLen: hasCr ? 2 : 1 });
      cursor = newlineIdx + 1;
    }

    const lines = lineOffsets.map((o) => doc.slice(o.start, o.end));
    const section = findConfiguredHeadingSection(lines, plugin.settings.timelineReadHeading);
    const ranges = [];
    for (let i = 0; i < lines.length; i++) {
      if (!section || i <= section.headingLine || i >= section.endLine) continue;
      const match = TIMESTAMP_LINE_RE.exec(lines[i]);
      if (!match) continue;

      const { start: lineFrom } = lineOffsets[i];
      const prefixLen = match[0].length - match[1].length;
      const from = lineFrom + prefixLen;
      const to = from + match[1].length;
      const isTimeCard = prefixLen > 0;

      let blockEndLine = i;
      if (isTimeCard) {
        for (let j = i + 1; j < lines.length; j++) {
          if (TIME_CARD_LINE_RE.test(lines[j])) break;
          if (/^(?:[ \t]{4}|\t)/.test(lines[j])) {
            blockEndLine = j;
            continue;
          }
          break;
        }
      }

      const endOffset = lineOffsets[blockEndLine];
      ranges.push({
        from,
        to,
        lineIndex: i,
        lineFrom,
        blockEnd: Math.min(endOffset.end + endOffset.eolLen, doc.length),
        isTimeCard
      });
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
      constructor(view) {
        this.decorations = buildDecorations(view.state.doc.toString());
      }
      update(update) {
        if (update.docChanged) this.decorations = buildDecorations(update.state.doc.toString());
      }
    },
    { decorations: (p) => p.decorations }
  );

  const isDeletedTimeBlock = (transaction, ts) => {
    if (!ts.isTimeCard) return false;
    let deletedWholeBlock = false;
    transaction.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
      if (inserted.length === 0 && fromA <= ts.lineFrom && toA >= ts.blockEnd) {
        deletedWholeBlock = true;
      }
    });
    return deletedWholeBlock;
  };

  const overlapsRange = (fromA, toA, rangeFrom, rangeTo) =>
    fromA === toA ? fromA > rangeFrom && fromA < rangeTo : fromA < rangeTo && toA > rangeFrom;

  const readonlyFilter = EditorState.transactionFilter.of((transaction) => {
    if (!plugin.settings.journalFlowReadonlyTimestamps || !transaction.docChanged || plugin._allowTimestampMutation > 0) {
      return transaction;
    }
    const activeFile = plugin.app.workspace.getActiveFile();
    if (!activeFile || !plugin.isInJournalFolder(activeFile.path)) return transaction;

    const ranges = getRanges(transaction.startState.doc.toString());
    if (!ranges.length) return transaction;

    const allowedTimeCardIndexes = new Set(
      ranges.filter((ts) => isDeletedTimeBlock(transaction, ts)).map((ts) => ts.lineIndex)
    );

    let violated = false;
    transaction.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
      if (violated) return;
      if (fromA === toA && inserted.length === 0) return;
      for (const ts of ranges) {
        if (ts.isTimeCard && allowedTimeCardIndexes.has(ts.lineIndex)) continue;
        if (overlapsRange(fromA, toA, ts.from, ts.to)) {
          violated = true;
          break;
        }
      }
    });

    if (!violated) return transaction;
    const notice = new Notice("日记中的时间戳不可编辑（如需移除请整块删除时间卡片）");
    notice.noticeEl.classList.add("journal-flow-timestamp-notice");
    return [];
  });

  return [decorationPlugin, readonlyFilter];
}

function highlightTimestampsInReadingView(element) {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const nodes = [];
  let node;
  while ((node = walker.nextNode())) nodes.push(node);
  for (const textNode of nodes) {
    const text = textNode.textContent || "";
    const match = TIMESTAMP_START_RE.exec(text);
    const parent = textNode.parentElement;
    if (!match || !parent || parent.closest("a, code, .journal-flow-timestamp")) continue;
    const span = document.createElement("span");
    span.className = "journal-flow-timestamp";
    span.textContent = match[0];
    parent.insertBefore(span, textNode);
    if (match[0].length < text.length) {
      parent.insertBefore(document.createTextNode(text.slice(match[0].length)), textNode);
    }
    textNode.remove();
  }
}

function isMobileJournalPlatform() {
  return !!(Platform?.isIosApp || Platform?.isAndroidApp || Platform?.isMobile);
}

function getAutoIndentContinuation(line) {
  const match = line.match(/^([ \t]*)([-*+]|\d+[.)])([ \t]+)(?:\[([^\]\r\n])\][ \t]*)?/);
  if (!match) return "    ";
  const [, indentation, originalMarker, spacing, taskStatus] = match;
  const marker = /^\d+[.)]$/.test(originalMarker)
    ? String(Number(originalMarker.slice(0, -1)) + 1) + originalMarker.slice(-1)
    : originalMarker;
  return indentation + marker + spacing + (taskStatus === undefined ? "" : "[ ] ");
}

function indentQuickCaptureBody(content) {
  const parts = String(content || "").split(/(\r\n|\r|\n)/);
  let insideTimeBlock = false;
  let hasTimeBlock = false;
  let changed = false;
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i];
    if (TIME_CARD_LINE_RE.test(line)) {
      insideTimeBlock = true;
      hasTimeBlock = true;
      continue;
    }
    if (insideTimeBlock && !/^[ \t]/.test(line)) {
      parts[i] = "    " + line;
      changed = true;
    }
  }
  while (hasTimeBlock && parts.length > 1 && /^[ \t]*$/.test(parts[parts.length - 1])) {
    parts.splice(parts.length - 2, 2);
    changed = true;
  }
  return changed ? parts.join("") : content;
}

function findConfiguredHeadingSection(lines, configuredHeading) {
  const configuredMatch = String(configuredHeading || "").trim().match(/^(#{1,6})[ \t]+(.+?)\s*$/);
  if (!configuredMatch) return null;
  const targetLevel = configuredMatch[1].length;
  const targetTitle = configuredMatch[2].replace(/[ \t]+#+[ \t]*$/, "").trim();
  if (!targetTitle) return null;

  let headingLine = -1;
  let endLine = lines.length;
  let fenceCharacter = "";
  let fenceLength = 0;
  let firstContentLine = 0;
  if ((lines[0] || "").replace(/^\uFEFF/, "").trim() === "---") {
    const closingLine = lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)[ \t]*$/.test(line.trim()));
    if (closingLine < 0) return null;
    firstContentLine = closingLine + 1;
  }
  for (let i = firstContentLine; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fenceCharacter) {
      if (fenceMatch && fenceMatch[1][0] === fenceCharacter && fenceMatch[1].length >= fenceLength) {
        fenceCharacter = "";
        fenceLength = 0;
      }
      continue;
    }
    if (fenceMatch) {
      fenceCharacter = fenceMatch[1][0];
      fenceLength = fenceMatch[1].length;
      continue;
    }

    const match = line.match(/^ {0,3}(#{1,6})[ \t]+(.+?)\s*$/);
    if (!match) continue;
    const level = match[1].length;
    const title = match[2].replace(/[ \t]+#+[ \t]*$/, "").trim();
    if (headingLine < 0) {
      if (level === targetLevel && title === targetTitle) headingLine = i;
    } else if (level <= targetLevel) {
      endLine = i;
      break;
    }
  }
  return headingLine < 0 ? null : { headingLine, endLine };
}

function isLineInConfiguredHeadingSection(lines, lineIndex, configuredHeading) {
  if (lineIndex < 0 || lineIndex >= lines.length) return false;
  const section = findConfiguredHeadingSection(lines, configuredHeading);
  return !!section && lineIndex > section.headingLine && lineIndex < section.endLine;
}

function getJournalViewForEvent(plugin, event) {
  const target = event?.target instanceof HTMLElement ? event.target : null;
  const editorDom = target?.closest?.(".cm-editor");
  if (!editorDom) return null;

  const isMatched = (view) => {
    if (!(view instanceof MarkdownView) || !view.editor || !view.file) return false;
    if (!plugin.isInJournalFolder(view.file.path)) return false;
    const cmRoot = view.editor.cm?.dom || view.containerEl;
    return !!(cmRoot && (cmRoot.contains(editorDom) || editorDom.contains(cmRoot)));
  };

  const activeView = plugin.app.workspace.getActiveViewOfType(MarkdownView);
  if (isMatched(activeView)) return activeView;

  let matchedView = null;
  plugin.app.workspace.iterateAllLeaves((leaf) => {
    if (!matchedView && isMatched(leaf?.view)) matchedView = leaf.view;
  });
  return matchedView;
}

function isJournalEditorEventTarget(event) {
  const target = event?.target;
  return target instanceof HTMLElement && (target.isContentEditable || !!target.closest?.(".cm-editor"));
}

function isAutocompleteOrModalOpen() {
  return !!document.querySelector(".prompt, .modal-container, .cm-tooltip-autocomplete, .suggestion-container")?.getClientRects().length;
}

function applyJournalEnterIndent(plugin, event) {
  if (event.defaultPrevented || !isJournalEditorEventTarget(event)) return false;
  if (event.isComposing && event.type === "keydown") return false;
  if (Date.now() < (plugin._autoIndentGuardUntil || 0) || isAutocompleteOrModalOpen()) return false;

  const editor = getJournalViewForEvent(plugin, event)?.editor;
  if (!editor) return false;

  const cursor = editor.getCursor("from");
  const line = editor.getLine(cursor.line) || "";
  const lines = Array.from({ length: editor.lineCount() }, (_value, index) => editor.getLine(index) || "");
  if (!isLineInConfiguredHeadingSection(lines, cursor.line, plugin.settings.timelineReadHeading)) return false;
  if (!plugin.settings.autoIndentJournalLines) return false;

  let insertText = null;
  if (TIMESTAMP_LINE_RE.test(line)) {
    insertText = "\n    ";
  } else if (plugin.settings.autoIndentJournalLines) {
    insertText = "\n" + getAutoIndentContinuation(line);
  }
  if (!insertText) return false;

  plugin._autoIndentGuardUntil = Date.now() + (isMobileJournalPlatform() ? 140 : 80);
  event.preventDefault();
  event.stopPropagation();
  plugin.runWithAllowedTimestampMutation(() => {
    editor.replaceSelection(insertText);
  });
  return true;
}

function handleAutoIndentEnter(plugin, event) {
  if (
    (event.key !== "Enter" && event.keyCode !== 13) ||
    event.shiftKey || event.ctrlKey || event.metaKey || event.altKey
  ) return;
  applyJournalEnterIndent(plugin, event);
}

function handleAutoIndentBeforeInput(plugin, event) {
  if (event.inputType !== "insertParagraph" && event.inputType !== "insertLineBreak") return;
  applyJournalEnterIndent(plugin, event);
}

function handleAutoIndentPaste(plugin, event) {
  if (!plugin.settings.autoIndentJournalLines || event.defaultPrevented) return;
  const editor = getJournalViewForEvent(plugin, event)?.editor;
  if (!editor) return;
  const cursor = editor.getCursor("from");
  const lines = Array.from({ length: editor.lineCount() }, (_value, index) => editor.getLine(index) || "");
  if (!isLineInConfiguredHeadingSection(lines, cursor.line, plugin.settings.timelineReadHeading)) return;
  const text = event.clipboardData?.getData("text/plain") || event.clipboardData?.getData("text") || "";
  if (!text || !/[\r\n]/.test(text)) return;
  event.preventDefault();
  event.stopPropagation();
  const indented = text.split(/\r\n|\r|\n/).map((line, i) => (i === 0 ? line : "    " + line)).join("\n");
  plugin.runWithAllowedTimestampMutation(() => {
    editor.replaceSelection(indented);
  });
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
    this.contentEl.createDiv({
      cls: "journal-timeline-hint",
      text: "选择起止日期；时间留空时不限制时分秒，填写时间时精确到秒。"
    });
    const fields = this.contentEl.createDiv({ cls: "journal-time-range-fields" });
    const makeField = (labelText, rangeDate, rangeTime) => {
      const field = fields.createDiv({ cls: "journal-time-range-field" });
      field.createSpan({ text: labelText });
      const inputs = field.createDiv({ cls: "journal-time-range-inputs" });
      const dateInput = inputs.createEl("input", { type: "date" });
      dateInput.value = rangeDate || "";
      const timeInput = inputs.createEl("input", { type: "time" });
      timeInput.step = "1";
      timeInput.value = rangeTime || "";
      return { dateInput, timeInput };
    };
    const start = makeField("开始", this.currentRange?.startDate, this.currentRange?.startTime);
    const end = makeField("结束", this.currentRange?.endDate, this.currentRange?.endTime);

    const buttons = this.contentEl.createDiv({ cls: "journal-timeline-buttons" });
    buttons.createEl("button", { text: "清除筛选" }).onclick = () => { this.onApply(null); this.close(); };
    buttons.createEl("button", { text: "取消" }).onclick = () => this.close();
    buttons.createEl("button", { text: "应用", cls: "mod-cta" }).onclick = () => {
      const startDateValue = start.dateInput.value;
      const startTimeValue = start.timeInput.value ? normalizeTimeInput(start.timeInput.value) : "";
      const endDateValue = end.dateInput.value;
      const endTimeValue = end.timeInput.value ? normalizeTimeInput(end.timeInput.value) : "";
      if (!startDateValue || !endDateValue) {
        new Notice("请选择开始和结束日期");
        return;
      }
      const startKey = dateTimeKey(startDateValue, startTimeValue || "00:00:00");
      const endKey = dateTimeKey(endDateValue, endTimeValue || "23:59:59");
      if (startKey > endKey) {
        new Notice("开始时间不能晚于结束时间");
        return;
      }
      this.onApply({ startDate: startDateValue, startTime: startTimeValue, endDate: endDateValue, endTime: endTimeValue });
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
    const { contentEl, titleEl } = this;
    titleEl.setText("管理归档列表");
    contentEl.createDiv({
      cls: "journal-timeline-hint",
      text: "勾选的目标将从视图下拉框中隐藏（归档）。取消勾选即可恢复显示。"
    });
    this._targets = [...this.plugin.collectAllTargetsFromViews(), UNLINKED_FILTER];
    if (!this._targets.length) {
      contentEl.createEl("p", { text: "当前没有可归档的链接目标。请先打开时间轴并加载数据。" });
      contentEl.createDiv({ cls: "journal-timeline-buttons" }).createEl("button", { text: "关闭" }).onclick = () => this.close();
      return;
    }
    const searchInput = contentEl.createDiv({ cls: "journal-archive-search" }).createEl("input", { type: "text", placeholder: "搜索目标…" });
    searchInput.oninput = () => { this._query = searchInput.value || ""; this.renderList(); };

    this.listEl = contentEl.createDiv({ cls: "journal-archive-list" });
    const buttons = contentEl.createDiv({ cls: "journal-timeline-buttons" });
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
    const query = this._query.toLowerCase();
    const visible = this._targets.filter((target) => !query || filterLabel(target).toLowerCase().includes(query));
    if (!visible.length) {
      this.listEl.createDiv({ cls: "journal-archive-empty", text: "无匹配项" });
      return;
    }
    const frag = document.createDocumentFragment();
    for (const target of visible) {
      const row = document.createElement("div");
      row.className = "journal-archive-row";
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = this._selected.has(target);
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
    const { contentEl, titleEl } = this;
    titleEl.setText("插入筛选链接");
    contentEl.createDiv({
      cls: "journal-timeline-hint",
      text: "搜索并选择链接目标，插入的自定义链接会打开时间轴并切换到该筛选。"
    });
    this._targets = ["", UNLINKED_FILTER, ...this.plugin.collectAllTargetsFromViews()];
    const searchWrap = contentEl.createDiv({ cls: "journal-filter-search" });
    this.searchInputEl = searchWrap.createEl("input", { type: "text", placeholder: "搜索链接目标" });
    this.searchResultsEl = searchWrap.createDiv({ cls: "journal-filter-search-results" });
    this.searchInputEl.oninput = () => { this._query = this.searchInputEl.value || ""; this.renderSearchResults(); };
    this.searchInputEl.onkeydown = (e) => {
      if (e.key === "Enter") this.searchResultsEl.querySelector(".journal-filter-search-item")?.click();
    };
    const buttons = contentEl.createDiv({ cls: "journal-timeline-buttons" });
    buttons.createEl("button", { text: "插入", cls: "mod-cta" }).onclick = () => {
      try {
        this.onSubmit(buildFilterMarkdownLink(this._filter));
        new Notice("已插入链接");
      } catch (error) {
        reportError("insert filter link failed", error, "插入失败");
      }
      this.close();
    };
    buttons.createEl("button", { text: "取消" }).onclick = () => this.close();
    this.renderSearchResults();
    setTimeout(() => this.searchInputEl?.focus(), 0);
  }
  renderSearchResults() {
    if (!this.searchResultsEl) return;
    this.searchResultsEl.empty();
    const query = this._query.trim().toLowerCase();
    const visible = this._targets.filter((target) => !query || filterLabel(target).toLowerCase().includes(query));
    if (!visible.length) {
      this.searchResultsEl.createDiv({ cls: "journal-filter-search-empty", text: "没有匹配的链接目标" });
      return;
    }
    const frag = document.createDocumentFragment();
    for (const target of visible) {
      const item = document.createElement("div");
      item.className = "journal-filter-search-item";
      if (target === this._filter) item.classList.add("is-active");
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
    this.options = Object.assign({ live: true, compact: false }, options);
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
    return !!(
      this.filterEl?.value ||
      this.timeRangeFilter ||
      this._quickFilterQueries.length ||
      this.getActiveSearchQuery() ||
      this.options.exclude?.length
    );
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
    if (!["full", "mini"].includes(state)) return;
    this._drawerState = state;
    this.drawerEl?.classList.toggle("is-mini", this._drawerState === "mini");
  }

  _markSelfModify(path) {
    const previous = this._selfModifyPaths.get(path);
    if (previous) clearTimeout(previous);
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
        if (timer) {
          clearTimeout(timer);
          this._selfModifyPaths.delete(file.path);
          return;
        }
        this.scheduleRefresh();
      };
      this._eventRefs.push(
        this.app.vault.on("modify", onModify),
        this.app.vault.on("create", onChange),
        this.app.vault.on("delete", onChange),
        this.app.vault.on("rename", (file, oldPath) => {
          if (this.plugin.isInJournalFolder(file.path) || this.plugin.isInJournalFolder(oldPath)) {
            this.scheduleRefresh();
          }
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
    for (const timer of this._selfModifyPaths.values()) clearTimeout(timer);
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
    this.filterEl.onchange = () => {
      this.cleanupTempArchivedOptions();
      this.renderView();
    };

    const addBtn = (icon, title, onClick) => {
      const btn = toolbar.createEl("button");
      setIcon(btn, icon);
      btn.title = title;
      btn.onclick = onClick;
      return btn;
    };
    addBtn("search", "搜索时间块文本或链接目标", () => this.toggleSearch());
    addBtn("refresh-cw", "刷新时间轴并重新读取设置", () =>
      this.plugin.reloadSettingsAndRefresh().catch((err) => reportError("manual refresh failed", err, "刷新失败"))
    );
    const insertTimeBlockBtn = toolbar.createEl("button");
    setIcon(insertTimeBlockBtn, "calendar-plus");
    insertTimeBlockBtn.title = "插入时间卡片";
    insertTimeBlockBtn.onclick = () => this.plugin.insertTimeBlockWithActiveFilter().catch((err) =>
      reportError("insert from toolbar failed", err, "插入失败")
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
      if (m.isValid()) return m.format("YYYY-MM-DD");
    }
    if (raw) {
      const value = String(raw).slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
    }
    return null;
  }

  parseContent(content, date, sourcePath) {
    const entries = [];
    const rawLinesAll = String(content || "").replace(/\r\n?/g, "\n").split("\n");
    for (const block of parseTimelineBlocks(content)) {
      const text = block.text.trim();
      if (!text) continue;
      const taskLineNumbers = [];
      const taskTextIndexes = [];
      const rawLines = text.split("\n");
      let scanLine = block.line + 1;
      for (let idx = 0; idx < rawLines.length; idx++) {
        const candidateLine = rawLines[idx];
        if (!TASK_LINE_RE.test(candidateLine)) continue;
        let matchedLine = -1;
        for (let offset = 0; offset <= 2; offset++) {
          const checkLine = block.line + idx + offset;
          if (checkLine >= rawLinesAll.length) break;
          if (TASK_LINE_RE.test(rawLinesAll[checkLine]) && rawLinesAll[checkLine].trim() === candidateLine.trim()) {
            matchedLine = checkLine;
            break;
          }
        }
        if (matchedLine === -1) {
          for (let lineNo = scanLine; lineNo <= block.endLine; lineNo++) {
            if (TASK_LINE_RE.test(rawLinesAll[lineNo]) && rawLinesAll[lineNo].trim() === candidateLine.trim()) {
              matchedLine = lineNo;
              scanLine = lineNo + 1;
              break;
            }
          }
        }
        if (matchedLine !== -1) {
          taskLineNumbers.push(matchedLine);
          taskTextIndexes.push(idx);
        }
      }
      const linkTargets = new Set();
      for (const m of text.matchAll(LINK_RE)) {
        const target = m[1].trim();
        if (target) linkTargets.add(target);
      }
      entries.push({
        date,
        month: date.slice(0, 7),
        time: block.time,
        text,
        sourcePath,
        line: block.line,
        endLine: block.endLine,
        endCh: block.endCh,
        taskLineNumbers,
        taskTextIndexes,
        linkTargets,
        hasLink: linkTargets.size > 0
      });
    }
    return entries;
  }

  getMarkdownFilesInFolder(folder) {
    if (!folder) return [];
    const root = this.app.vault.getAbstractFileByPath(folder);
    if (!(root instanceof TFolder)) return [];
    const files = [];
    const folders = [root];
    while (folders.length) {
      const current = folders.pop();
      for (const child of current.children) {
        if (child instanceof TFolder) folders.push(child);
        else if (child instanceof TFile && child.extension.toLowerCase() === "md") files.push(child);
      }
    }
    return files;
  }

  getContentInConfiguredHeading(content) {
    const configuredHeading = String(this.plugin.settings.timelineReadHeading || "").trim();
    const configuredMatch = configuredHeading.match(/^(#{1,6})[ \t]+(.+?)\s*$/);
    if (!configuredMatch) return null;
    const targetLevel = configuredMatch[1].length;
    const targetTitle = configuredMatch[2].replace(/[ \t]+#+[ \t]*$/, "").trim();
    if (!targetTitle) return null;

    const lines = String(content || "").replace(/\r\n?/g, "\n").split("\n");
    let inSection = false;
    let fenceCharacter = "";
    let fenceLength = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})/);
      if (fenceCharacter) {
        if (fenceMatch && fenceMatch[1][0] === fenceCharacter && fenceMatch[1].length >= fenceLength) {
          fenceCharacter = "";
          fenceLength = 0;
        }
        if (!inSection) lines[i] = "";
        continue;
      }
      if (fenceMatch) {
        fenceCharacter = fenceMatch[1][0];
        fenceLength = fenceMatch[1].length;
        if (!inSection) lines[i] = "";
        continue;
      }

      const headingMatch = line.match(/^ {0,3}(#{1,6})[ \t]+(.+?)\s*$/);
      if (headingMatch) {
        const level = headingMatch[1].length;
        const title = headingMatch[2].replace(/[ \t]+#+[ \t]*$/, "").trim();
        if (inSection && level <= targetLevel) inSection = false;
        if (level === targetLevel && title === targetTitle) inSection = true;
        if (!inSection || level === targetLevel) lines[i] = "";
      } else if (!inSection) {
        lines[i] = "";
      }
    }
    return lines.join("\n");
  }

  async getFileEntries(file, force) {
    const cached = this.plugin.fileCache.get(file.path);
    if (!force && cached?.mtime === file.stat.mtime && cached?.size === file.stat.size) {
      return cached.entries;
    }
    let content;
    try { content = await this.app.vault.cachedRead(file); } catch (_) { return []; }
    const date = this.extractDate(file);
    const scopedContent = this.getContentInConfiguredHeading(content);
    const entries = date && scopedContent !== null ? this.parseContent(scopedContent, date, file.path) : [];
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
    const order = this.options.sort || this.plugin.settings.sortOrder;
    const files = (folder ? this.getMarkdownFilesInFolder(folder) : []).filter((f) => !f.name.startsWith(EXPORT_PREFIX));
    const results = [];
    let index = 0;
    const workers = Array.from({ length: Math.min(8, files.length) }, async () => {
      while (index < files.length) {
        const entries = await this.getFileEntries(files[index++], force);
        results.push(...entries);
      }
    });
    await Promise.all(workers);
    return this.plugin.sortEntries(results, order);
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
    const key = `${list.join(" ")} ${pinned.join(" ")} ${archiveEnabled ? "A" + archivedList.slice().sort().join(" ") : "N"}`;
    if (key === this._lastTargetsKey) return;
    this._lastTargetsKey = key;

    const current = this.filterEl.value;
    const currentTempArchived = Array.from(this.filterEl.options).find(
      (o) => o.dataset?.tempArchived && o.value === current
    );

    const archivedSet = new Set(archivedList);
    const pinnedSet = new Set(pinned);
    this.filterEl.empty();
    this.filterEl.createEl("option", { value: "", text: "全部" });
    if (!archivedSet.has(UNLINKED_FILTER)) {
      this.filterEl.createEl("option", {
        value: UNLINKED_FILTER,
        text: (pinnedSet.has(UNLINKED_FILTER) ? "★ " : "") + "无链接"
      });
    }
    for (const target of list) {
      if (!archivedSet.has(target)) {
        this.filterEl.createEl("option", { value: target, text: (pinnedSet.has(target) ? "★ " : "") + target });
      }
    }
    for (const target of pinned) {
      if (!list.includes(target) && !archivedSet.has(target)) {
        this.filterEl.createEl("option", { value: target, text: "★ " + target });
      }
    }
    const options = this.getFilterOptionValues();
    if (current === UNLINKED_FILTER || (current && options.includes(current))) {
      this.filterEl.value = current;
    } else if (currentTempArchived && archiveEnabled && archivedSet.has(current)) {
      this.filterEl.appendChild(currentTempArchived);
      this.filterEl.value = current;
    } else {
      this.filterEl.value = "";
    }
  }

  renderPinnedFilters() {
    if (!this.pinnedEl) return;
    this.pinnedEl.empty();
    const pinned = this.plugin.settings.pinnedFilters || [];
    if (!pinned.length) { this.pinnedEl.addClass("is-empty"); return; }
    this.pinnedEl.removeClass("is-empty");
    const pinnedIcon = this.pinnedEl.createSpan({ cls: "journal-timeline-filter-icon", text: "📌" });
    pinnedIcon.setAttribute("aria-hidden", "true");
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
        () => {
          if (this.filterEl) this.filterEl.value = this.filterEl.value === target ? "" : target;
          this.renderView();
        },
        () => this.openPinnedFilterTarget(target)
      );
    }
  }

  renderQuickFilters() {
    if (!this.quickFiltersEl) return;
    this.quickFiltersEl.empty();
    const quickFilters = (this.plugin.settings.quickFilters || [])
      .filter((filter) => typeof filter?.name === "string" && filter.name.trim() && typeof filter?.query === "string" && filter.query.trim());
    if (!quickFilters.length) {
      this.quickFiltersEl.addClass("is-empty");
      return;
    }
    this.quickFiltersEl.removeClass("is-empty");
    const quickFilterIcon = this.quickFiltersEl.createSpan({ cls: "journal-timeline-filter-icon", text: "⚡" });
    quickFilterIcon.setAttribute("aria-hidden", "true");
    const currentQueries = this._quickFilterQueries;
    for (const filter of quickFilters) {
      const name = filter.name.trim();
      const query = filter.query.trim();
      const chip = this.quickFiltersEl.createDiv({ cls: "journal-timeline-chip" });
      if (currentQueries.includes(query)) chip.addClass("is-active");
      chip.setAttribute("role", "button");
      chip.setAttribute("aria-pressed", String(currentQueries.includes(query)));
      chip.tabIndex = 0;
      chip.title = `搜索：${query}`;
      chip.createSpan({ cls: "journal-timeline-chip-label", text: name });
      const toggle = () => this.toggleQuickFilter(query);
      chip.addEventListener("click", toggle);
      chip.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          toggle();
        }
      });
    }
  }

  getSearchSummary(query) {
    const normalized = String(query || "").trim().toLowerCase();
    const quickQueries = this._quickFilterQueries;
    const quickFilteredEntries = quickQueries.length
      ? this.lastEntries.filter((entry) => quickQueries.every((q) => this.matchesSearchQuery(entry, q)))
      : this.lastEntries;
    const entries = quickQueries.length && normalized
      ? quickFilteredEntries.filter((entry) => this.matchesSearchQuery(entry, normalized))
      : quickFilteredEntries;
    const candidates = quickQueries.length
      ? [
          ...new Set(entries.flatMap((entry) => [...(entry.linkTargets || [])])),
          ...(entries.some((entry) => !entry.hasLink) ? [UNLINKED_FILTER] : [])
        ]
      : [...this._allTargets, UNLINKED_FILTER];
    const matches = candidates.filter((target) => filterLabel(target).toLowerCase().includes(normalized));
    const textMatchCount = entries.filter((entry) => String(entry.text || "").toLowerCase().includes(normalized)).length;
    return {
      matches,
      text: `${matches.length ? `链接匹配到 ${matches.length} 个` : "链接无匹配目标"}；${textMatchCount ? `正文匹配到 ${textMatchCount} 条` : "正文无匹配结果"}`
    };
  }

  matchesSearchQuery(entry, query) {
    const normalized = String(query || "").toLowerCase();
    return String(entry.text || "").toLowerCase().includes(normalized) ||
      [...(entry.linkTargets || [])].some((target) => target.toLowerCase().includes(normalized));
  }

  applyFilter(entries) {
    let result = entries;
    const quickQueries = this._quickFilterQueries;
    const manualQuery = this.getActiveSearchQuery().toLowerCase();
    if (this.options.exclude?.length) {
      result = result.filter((e) => !this.options.exclude.some((t) => e.linkTargets?.has(t)));
    }
    if (this.timeRangeFilter) {
      const start = this.timeRangeFilter.startDate
        ? dateTimeKey(this.timeRangeFilter.startDate, this.timeRangeFilter.startTime || "00:00:00")
        : null;
      const end = this.timeRangeFilter.endDate
        ? dateTimeKey(this.timeRangeFilter.endDate, this.timeRangeFilter.endTime || "23:59:59")
        : null;
      result = result.filter((e) => {
        const ts = dateTimeKey(e.date, e.time);
        return (!start || ts >= start) && (!end || ts <= end);
      });
    }
    if (quickQueries.length) {
      result = result.filter((entry) => quickQueries.every((query) => this.matchesSearchQuery(entry, query)));
    }
    if (manualQuery) result = result.filter((entry) => this.matchesSearchQuery(entry, manualQuery));
    const selected = this.filterEl?.value;
    if (!selected) return result;
    if (selected === UNLINKED_FILTER) return result.filter((e) => !e.hasLink);
    return result.filter((e) => !!e.linkTargets?.has(selected));
  }

  cleanupTempArchivedOptions(keepValue = this.filterEl?.value) {
    if (!this.filterEl) return;
    for (const option of Array.from(this.filterEl.options)) {
      if (option.dataset?.tempArchived && option.value !== keepValue) option.remove();
    }
  }

  _ensureTempArchivedOption(wanted) {
    if (!wanted || !this.plugin.settings.archiveEnabled || !(this.plugin.settings.archivedFilters || []).includes(wanted)) {
      return false;
    }
    this.cleanupTempArchivedOptions(wanted);
    if (!this.getFilterOptionValues().includes(wanted)) {
      const opt = this.filterEl.createEl("option", { value: wanted, text: wanted + "（已归档）" });
      opt.dataset.tempArchived = "1";
    }
    this.filterEl.value = wanted;
    return true;
  }

  _selectFilterOption(wanted) {
    if (wanted === "" || this.getFilterOptionValues().includes(wanted)) {
      this.filterEl.value = wanted;
      return true;
    }
    return this._ensureTempArchivedOption(wanted);
  }

  async applyExternalFilter(filter) {
    if (this._initialRenderPromise) await this._initialRenderPromise;
    const wanted = filter || "";
    if (!this.filterEl) { this._pendingFilter = wanted; return; }
    if (this._selectFilterOption(wanted)) {
      this.renderView();
      return;
    }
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
    new TimeRangeFilterModal(this.app, this.timeRangeFilter, (range) => {
      this.timeRangeFilter = range;
      this.renderView();
    }).open();
  }

  async toggleSortOrder() {
    this.plugin.settings.sortOrder = this.plugin.settings.sortOrder === "asc" ? "desc" : "asc";
    await this.plugin.saveSettings();
    for (const renderer of [...this.plugin.renderers]) {
      try { renderer.resortEntries(); } catch (err) { reportError("refresh renderer failed", err, null); }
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
    const keepQuickFilter = this._quickFilterQueries.length > 0;
    const hadQuery = !!this.searchInputEl?.value;
    if (keepQuickFilter) this.clearSearchInput();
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
    if (this._quickFilterQueries.length > 0) this._quickFilterQueries = [];
  }

  updateSearchResults() {
    if (!this.searchResultsEl || !this.searchInputEl) return;
    const query = (this.searchInputEl.value || "").trim().toLowerCase();
    this.searchResultsEl.empty();
    this.renderView();
    if (!query) return;
    const summary = this.getSearchSummary(query);
    const matches = summary.matches;
    const archived = new Set(this.plugin.settings.archiveEnabled ? this.plugin.settings.archivedFilters || [] : []);
    const pinned = new Set(this.plugin.settings.pinnedFilters || []);
    const current = this.filterEl?.value || "";
    this.searchResultsEl.createDiv({ cls: "journal-filter-search-empty", text: summary.text });
    for (const target of matches.slice(0, 50)) {
      const item = this.searchResultsEl.createDiv({ cls: "journal-filter-search-item" });
      if (target === current) item.classList.add("is-active");
      if (archived.has(target)) item.classList.add("is-archived");
      const prefix = `${pinned.has(target) ? "★ " : ""}${archived.has(target) ? "📦 " : ""}`;
      item.textContent = prefix + filterLabel(target);
      item.onclick = () => {
        this.resetSearch();
        this.searchWrapEl.classList.add("is-hidden");
        this.applyExternalFilter(target);
      };
    }
  }

  toggleQuickFilter(query) {
    if (!this.searchWrapEl || !this.searchInputEl) return;
    const selectedIndex = this._quickFilterQueries.indexOf(query);
    if (selectedIndex >= 0) this._quickFilterQueries.splice(selectedIndex, 1);
    else this._quickFilterQueries.push(query);
    clearTimeout(this._searchDebounce);
    this._searchDebounce = null;
    if (this.searchWrapEl.classList.contains("is-hidden")) {
      this.clearSearchInput();
      this.renderView();
    } else if (this.getActiveSearchQuery()) {
      this.updateSearchResults();
    } else {
      this.renderView();
    }
  }

  getHistoryRangeAction() {
    const recentDays = this.plugin.settings.timelineRecentDays;
    if (recentDays === 0) return { title: "全部历史（默认时间范围）", icon: "history", disabled: true };
    if (this.showAllHistory) return { title: `查看默认范围（近${recentDays}天）`, icon: "calendar", disabled: false };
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
    if (!target || target === UNLINKED_FILTER) {
      new Notice(target === UNLINKED_FILTER ? "“无链接”没有对应文件" : "置顶目标为空");
      return;
    }
    let file = this.app.metadataCache.getFirstLinkpathDest(target, "");
    if (!(file instanceof TFile)) {
      const clean = target.replace(/\.md$/i, "");
      file = this.app.vault.getMarkdownFiles().find((c) => c.basename === clean || c.path.replace(/\.md$/i, "") === clean) || null;
    }
    if (!(file instanceof TFile)) return new Notice("找不到对应文件：" + target);
    try {
      await this.plugin.openFileInWorkspace(file);
    } catch (err) {
      reportError("open pinned filter target failed", err, null);
      new Notice("打开文件失败：" + target);
    }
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
    const historyAction = this.getHistoryRangeAction();
    menu.addItem((item) => item.setTitle("重置所有筛选").setIcon("home").setDisabled(!this.hasActiveFilters()).onClick(() => this.goHome()));
    menu.addItem((item) => item.setTitle("筛选卡片时间" + (this.timeRangeFilter ? "（已启用）" : "")).setIcon("calendar").onClick(() => this.openTimeRangeFilter()));
    menu.addItem((item) => item.setTitle(historyAction.title).setIcon(historyAction.icon).setDisabled(historyAction.disabled).onClick(() => this.onHistoryRangeButtonClick()));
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
      link.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        const href = link.getAttribute("data-href") || link.getAttribute("href");
        if (href) {
          this.app.workspace.openLinkText(href, sourcePath || "", event.ctrlKey || event.metaKey || event.button === 1);
        }
      });
    }
  }

  bindTaskCheckboxes(containerEl, entry) {
    if (!containerEl || !entry.taskLineNumbers?.length) return;
    const checkboxes = containerEl.querySelectorAll('input[type="checkbox"]');
    const count = Math.min(checkboxes.length, entry.taskLineNumbers.length);
    for (let index = 0; index < count; index++) {
      const checkbox = checkboxes[index];
      if (checkbox.dataset.journalFlowTaskBound) continue;
      checkbox.dataset.journalFlowTaskBound = "1";
      checkbox.disabled = false;
      const textIndex = entry.taskTextIndexes?.[index] ?? -1;
      checkbox.addEventListener("click", (event) => {
        event.stopPropagation();
        Promise.resolve().then(async () => {
          const next = checkbox.checked;
          try {
            const changed = await this.toggleTaskInSource(entry, entry.taskLineNumbers[index], next);
            if (!changed) { checkbox.checked = !next; return; }
            if (textIndex >= 0) {
              const lines = entry.text.split("\n");
              if (textIndex < lines.length) {
                lines[textIndex] = setTaskLineChecked(lines[textIndex], next);
                entry.text = lines.join("\n");
              }
            }
          } catch (error) {
            checkbox.checked = !next;
            reportError("toggle task failed", error, "修改任务状态失败");
            return;
          }
          try {
            const card = containerEl.closest(".journal-time-card");
            if (this._activeViewRenders) {
              await this.renderView();
            } else if (card?.isConnected) {
              const textEl = card.querySelector(".journal-time-card-text");
              if (textEl) {
                textEl.empty();
                await this.renderMarkdown(entry.text, textEl, entry.sourcePath, entry);
              }
            }
          } catch (error) {
            reportError("refresh after task toggle failed", error, "任务已保存，但时间轴显示更新失败");
          }
        });
      });
    }
  }

  async toggleTaskInSource(entry, sourceLine, checked) {
    const file = this.app.vault.getAbstractFileByPath(entry.sourcePath);
    if (!(file instanceof TFile)) throw new Error("找不到源文件：" + entry.sourcePath);
    const guard = this._markSelfModify(entry.sourcePath);
    let matchedTask = false;
    let unsupportedStatus = false;
    try {
      await this.plugin.runWithAllowedTimestampMutation(() =>
        this.app.vault.process(file, (data) => {
          const hasCrlf = data.includes("\r\n");
          const lines = data.replace(/\r\n?/g, "\n").split("\n");
          let targetIdx = -1;
          for (const candidate of [sourceLine, sourceLine - 1, sourceLine + 1]) {
            if (candidate >= 0 && candidate < lines.length && TASK_LINE_RE.test(lines[candidate])) {
              targetIdx = candidate;
              break;
            }
          }
          if (targetIdx === -1) return data;
          const match = lines[targetIdx].match(TASK_LINE_RE);
          if (!match) return data;
          matchedTask = true;
          if (match[2] !== " " && match[2].toLowerCase() !== "x") { unsupportedStatus = true; return data; }
          lines[targetIdx] = setTaskLineChecked(lines[targetIdx], checked);
          entry.taskLineNumbers = entry.taskLineNumbers.map((line) => (line === sourceLine ? targetIdx : line));
          return lines.join(hasCrlf ? "\r\n" : "\n");
        })
      );
      if (unsupportedStatus) { this._clearSelfModify(entry.sourcePath, guard); return false; }
      if (!matchedTask) throw new Error("找不到对应的任务行：" + sourceLine);
    } catch (error) {
      this._clearSelfModify(entry.sourcePath, guard);
      throw error;
    }
    this.plugin.fileCache.delete(entry.sourcePath);
    return true;
  }

  bindTimeClick(timeEl, entry) {
    timeEl.title = "单击跳转到原文 · 长按进入编辑";
    let longPressFired = false;
    let lastPointerType = "mouse";
    let lastPointerDownAt = 0;
    const triggerEdit = () => {
      longPressFired = true;
      navigator.vibrate?.(30);
      this.jumpToSource(entry, "edit", { focusForInput: true, requireTodayDailyNote: false });
    };
    bindLongPress(timeEl, triggerEdit, {
      onAnyPointerDown: (e) => { lastPointerType = e.pointerType || "mouse"; lastPointerDownAt = Date.now(); },
      onPointerDown: (e) => { e.stopPropagation(); longPressFired = false; },
      isActive: () => !longPressFired
    });
    timeEl.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (longPressFired) { longPressFired = false; return; }
      this.jumpToSource(entry, "preview");
    });
    timeEl.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (lastPointerType !== "mouse" && Date.now() - lastPointerDownAt <= LONG_PRESS_MS + 1000 && !longPressFired) {
        triggerEdit();
      }
    });
  }

  bindCardLongPress(cardEl, entry) {
    let suppressClickUntil = 0;
    let lastPointerType = "mouse";
    let lastPointerDownAt = 0;
    let contextMenuHandled = false;
    const openMenu = (x, y) => {
      contextMenuHandled = true;
      if (!cardEl.isConnected || !this._mounted) return;
      suppressClickUntil = Date.now() + 1200;
      navigator.vibrate?.(30);
      this.showCardContextMenu(entry, x, y);
    };
    bindLongPress(cardEl, (pos) => openMenu(pos.clientX, pos.clientY), {
      onAnyPointerDown: (e) => { lastPointerType = e.pointerType || "mouse"; lastPointerDownAt = Date.now(); contextMenuHandled = false; },
      shouldStart: (e) => !e.target?.closest?.(".journal-time-card-time"),
      isActive: () => !contextMenuHandled
    });
    cardEl.addEventListener("contextmenu", (e) => {
      if (e.target?.closest?.(".journal-time-card-time")) return;
      e.preventDefault();
      if (lastPointerType !== "mouse" && Date.now() - lastPointerDownAt <= LONG_PRESS_MS + 1000) {
        e.stopPropagation();
        if (contextMenuHandled) return;
      }
      openMenu(e.clientX, e.clientY);
    });
    cardEl.addEventListener("click", (e) => {
      if (Date.now() < suppressClickUntil) { e.preventDefault(); e.stopPropagation(); suppressClickUntil = 0; }
    }, true);
  }

  showCardContextMenu(entry, x, y) {
    const menu = new Menu();
    menu.addItem((item) => item.setTitle("编辑").setIcon("pencil").onClick(() => this.jumpToSource(entry, "edit", { focusForInput: true, requireTodayDailyNote: false })));
    menu.addItem((item) => item.setTitle("引用").setIcon("quote").onClick(() =>
      this.quoteEntry(entry).catch((err) => reportError("quote entry failed", err, "引用失败"))
    ));
    menu.addItem((item) => item.setTitle("复制").setIcon("copy").onClick(() => this.plugin.writeClipboard(entry.text || "", "已复制内容")));
    menu.addItem((item) => item.setTitle("删除").setIcon("trash").onClick(() => this.deleteEntry(entry)));
    menu.showAtPosition({ x, y });
  }

  async quoteEntry(entry) {
    const sourceFile = this.app.vault.getAbstractFileByPath(entry.sourcePath);
    if (!(sourceFile instanceof TFile)) return new Notice("找不到引用来源：" + entry.sourcePath);
    const sameTimeEntries = (await this.getFileEntries(sourceFile, true)).filter((c) => c.date === entry.date && c.time === entry.time);
    if (!sameTimeEntries.length) return new Notice(`来源中已找不到 ${entry.date} ${entry.time} 的时间块`);
    const signature = String(entry.text || "").replace(/\s+/g, " ").slice(0, 80);
    const matching = signature ? sameTimeEntries.filter((c) => c.text.replace(/\s+/g, " ").startsWith(signature)) : [];
    const sourceEntry = (matching.length ? matching : sameTimeEntries).sort((a, b) => Math.abs(a.line - entry.line) - Math.abs(b.line - entry.line))[0];

    const target = await this.plugin.openTodayDailyNote();
    if (!target) return;
    const { file: targetFile, leaf, editor } = target;
    if (!(targetFile instanceof TFile) || !editor) {
      return new Notice("已打开今日日记，但未获取到编辑器，无法插入引用");
    }
    const quoteLines = String(sourceEntry.text || "").split("\n").map((l) => (l ? `> ${l}` : ">"));
    const dateTimeLabel = `${sourceEntry.date} ${sourceEntry.time}`;
    const nativeObsidianUrl = this.plugin.buildObsidianFileUrl(sourceFile.path);
    const quote = [`> [!quote] [${dateTimeLabel}](${escapeMarkdownLinkUrl(nativeObsidianUrl)})`, ...quoteLines].join("\n");
    const insertionText = this.plugin.formatInsertedTimeBlock(
      `- ${moment().format("HH:mm:ss ")}`,
      `${quote}\n\n    `
    );
    const placement = this.plugin.getTimeBlockInsertion(editor, insertionText);
    if (!placement) return new Notice(`未找到读取标题“${this.plugin.settings.timelineReadHeading}”，未插入引用`);
    if (placement.error) return new Notice(placement.error);
    const previousContent = editor.getValue();
    const guard = this._markSelfModify(targetFile.path);
    try {
      await this.plugin.runWithAllowedTimestampMutation(() => {
        editor.replaceRange(placement.insertion, placement.position);
      });
      if (editor.getValue() === previousContent) throw new Error("编辑器未接受引用插入（可能被只读保护拦截）");
      this.plugin._quickCaptureIndentSnapshots.set(targetFile.path, editor.getValue());
      this.plugin.fileCache.delete(targetFile.path);
      this.scheduleRefresh();
    } catch (error) {
      this._clearSelfModify(targetFile.path, guard);
      throw error;
    }
    try {
      this.plugin._suppressKeyboardUntil = 0;
      await this.plugin.focusEditorAt(editor, editor.offsetToPos(placement.cursorOffset), leaf, { focusForInput: true });
    } catch (error) {
      reportError("failed to focus quoted daily note", error, null);
      new Notice("引用已写入今日日记，但无法定位光标");
    }
  }

  async deleteEntry(entry) {
    const file = this.app.vault.getAbstractFileByPath(entry.sourcePath);
    if (!(file instanceof TFile)) return new Notice("找不到源文件：" + entry.sourcePath);
    const startLine = entry.line;
    const endLine = typeof entry.endLine === "number" ? entry.endLine : entry.line;
    const guard = this._markSelfModify(entry.sourcePath);
    try {
      await this.plugin.runWithAllowedTimestampMutation(() =>
        this.app.vault.process(file, (data) => {
          const hasCrlf = data.includes("\r\n");
          const lines = data.replace(/\r\n?/g, "\n").split("\n");
          if (startLine < 0 || startLine >= lines.length || endLine < startLine || endLine >= lines.length) return data;
          lines.splice(startLine, endLine - startLine + 1);
          return lines.join(hasCrlf ? "\r\n" : "\n");
        })
      );
      this.plugin.fileCache.delete(entry.sourcePath);
      const updated = await this.applyDeletedEntry(entry, startLine, endLine);
      if (!updated) this.scheduleRefresh();
    } catch (error) {
      this._clearSelfModify(entry.sourcePath, guard);
      reportError("delete entry failed", error, "删除失败");
    }
  }

  async applyDeletedEntry(entry, startLine, endLine) {
    if (this._rendering || this._activeViewRenders || !this.listEl || !this.filterEl) return false;
    const card = Array.from(this.listEl.querySelectorAll(".journal-time-card")).find(
      (el) => el.dataset.sourcePath === entry.sourcePath && Number(el.dataset.entryLine) === entry.line
    );
    const entryIndex = this.lastEntries.indexOf(entry);
    if (!card || entryIndex < 0) return false;
    const oldFilter = this.filterEl.value;
    const removedLines = endLine - startLine + 1;
    this.lastEntries.splice(entryIndex, 1);
    const cardsByLine = new Map(
      Array.from(this.listEl.querySelectorAll(".journal-time-card"))
        .filter((el) => el.dataset.sourcePath === entry.sourcePath)
        .map((el) => [Number(el.dataset.entryLine), el])
    );
    for (const cur of this.lastEntries) {
      if (cur.sourcePath !== entry.sourcePath || cur.line <= endLine) continue;
      const curCard = cardsByLine.get(cur.line);
      cur.line -= removedLines;
      cur.endLine -= removedLines;
      cur.taskLineNumbers = cur.taskLineNumbers.map((line) => line - removedLines);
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
        const targetLeaf = await this.plugin.openFileInWorkspace(file, undefined, true, !options.focusForInput);
        const editor = await this.plugin.ensureSourceMode(targetLeaf);
        if (editor) {
          await this.plugin.focusEditorAt(editor, { line: endLine, ch: endCh }, targetLeaf, {
            focusForInput: !!options.focusForInput,
            requireTodayDailyNote: options.requireTodayDailyNote ?? false
          });
          return editor;
        }
        targetLeaf.setEphemeralState({ line: endLine });
        new Notice("已打开源文件，但未获取到编辑器，无法精确定位到行尾");
        return null;
      }
      const targetLeaf = await this.plugin.openFileInWorkspace(file, { line: endLine, focus: false }, true, true);
      scrollLeafToLine(targetLeaf, endLine);
      await new Promise((r) => setTimeout(r, 90));
      scrollLeafToLine(targetLeaf, endLine);
      return null;
    } catch (error) {
      reportError("jump failed", error, "跳转失败");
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
      if (this.listEl && this._mounted) {
        this.listEl.empty();
        this.listEl.createEl("p", { text: "渲染出错：" + errorMessage(err) });
      }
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
      const visibleEntries = this.shouldLimitToRecent() ? filtered.filter((e) => e.date >= recentCutoff) : filtered;
      this.filteredEntries = visibleEntries;
      this.listEl.empty();
      if (!visibleEntries.length) { this.renderEmptyState(); return; }

      const appendHeading = (fragment, tag, className, dataKey, value) => {
        const el = document.createElement(tag);
        el.className = className;
        el.dataset[dataKey] = value;
        el.textContent = value;
        fragment.appendChild(el);
      };
      let lastYear = null, lastMonth = null, lastDate = null;
      const total = visibleEntries.length;
      for (let index = 0; index < total; index += RENDER_BATCH) {
        if (token !== this._renderToken || !this._mounted) return;
        const fragment = document.createDocumentFragment();
        const tasks = [];
        const end = Math.min(index + RENDER_BATCH, total);
        for (let pos = index; pos < end; pos++) {
          const entry = visibleEntries[pos];
          const year = entry.date.slice(0, 4);
          if (year !== lastYear) {
            appendHeading(fragment, "h1", "journal-timeline-year-heading", "year", year);
            lastYear = year; lastMonth = null; lastDate = null;
          }
          if (entry.month !== lastMonth) {
            appendHeading(fragment, "h2", "journal-timeline-month-heading", "month", entry.month);
            lastMonth = entry.month; lastDate = null;
          }
          if (entry.date !== lastDate) {
            appendHeading(fragment, "h3", "journal-timeline-date-heading", "date", entry.date);
            lastDate = entry.date;
          }
          const card = document.createElement("div");
          card.className = "journal-time-card";
          card.dataset.sourcePath = entry.sourcePath;
          card.dataset.entryLine = String(entry.line);
          if (!entry.hasLink) card.classList.add("is-unlinked");
          this.bindCardLongPress(card, entry);

          const timeEl = document.createElement("span");
          timeEl.className = "journal-time-card-time";
          timeEl.textContent = entry.time;
          this.bindTimeClick(timeEl, entry);

          const textEl = document.createElement("div");
          textEl.className = "journal-time-card-text markdown-rendered";
          card.append(timeEl, textEl);
          fragment.appendChild(card);
          tasks.push(this.renderMarkdown(entry.text, textEl, entry.sourcePath, entry));
        }
        this.listEl.appendChild(fragment);
        await Promise.all(tasks);
        if (end < total) await new Promise((r) => setTimeout(r, 0));
      }
      if (token !== this._renderToken || !this._mounted) return;
      const elapsed = typeof t0 === "number" ? Math.round(performance.now() - t0) : 0;
      const rangeLabel = this.shouldLimitToRecent() ? `近${this.plugin.settings.timelineRecentDays}天` : "全部历史";
      if (this.statusEl) {
        this.statusEl.setText(`${rangeLabel} · ${visibleEntries.length} 条${elapsed ? ` · ${elapsed}ms` : ""}`);
      }
      this.setupCollapsibleHeadings();
    } finally {
      this._activeViewRenders--;
    }
  }

  renderEmptyState() {
    if (!this.listEl || !this.filterEl) return;
    this.listEl.empty();
    if (this._readFolderInvalid) {
      this.listEl.createEl("p", { text: `读取文件夹不存在或不是文件夹：${this._readFolderPath}` });
    } else if (this._dailyFolderMissing) {
      this.listEl.createEl("p", { text: "请在 Obsidian 设置 → 核心插件 → 日记中设置日记文件夹。" });
    } else if (!this.lastEntries.length) {
      const heading = String(this.plugin.settings.timelineReadHeading || "").trim();
      if (!/^(#{1,6})[ \t]+.+/.test(heading)) {
        this.listEl.createEl("p", { text: "读取标题格式无效，请填写 Markdown 标题（如 ## Memos）。" });
      } else {
        this.listEl.createEl("p", { text: `未找到“${heading}”标题下的 “- hh:mm:ss” 格式时间块。` });
      }
    } else if (this.shouldLimitToRecent()) {
      this.listEl.createEl("p", { text: `近${this.plugin.settings.timelineRecentDays}天内没有时间块；可在插件设置中调整默认显示范围。` });
    } else {
      this.listEl.createEl("p", { text: `当前筛选下无结果（共 ${this.lastEntries.length} 条时间块，筛选：${filterLabel(this.filterEl.value)}）。` });
    }
    if (this.statusEl) this.statusEl.setText("");
  }

  async renderMarkdown(markdown, element, sourcePath, entry) {
    try {
      await MarkdownRenderer.render(this.app, markdown, element, sourcePath, this.plugin);
    } catch (error) {
      element.textContent = markdown;
      console.error(error);
    }
    this.bindInternalLinks(element, sourcePath);
    if (entry) this.bindTaskCheckboxes(element, entry);
  }

  syncHeadingArrow(el) {
    const arrow = el.querySelector(".journal-timeline-collapse-arrow");
    if (arrow) arrow.textContent = el.classList.contains("is-collapsed") ? "▸" : "▾";
  }

  setAllHeadingsCollapse(targetLevel) {
    if (!this.listEl) return;
    const children = Array.from(this.listEl.children);
    for (const el of children) {
      const level = HEADING_LEVELS[el.tagName];
      if (!level) continue;
      const shouldCollapse = (targetLevel === "year" && level === 1) || (targetLevel === "month" && level === 2) || (targetLevel === "date" && level === 3);
      el.classList.toggle("is-collapsed", shouldCollapse);
      this.syncHeadingArrow(el);
    }
    this.updateHeadingsVisibility();
  }

  setupCollapsibleHeadings() {
    if (!this.listEl) return;
    for (const el of Array.from(this.listEl.children)) {
      if (!HEADING_LEVELS[el.tagName] || el.dataset.collapsibleBound) continue;
      el.dataset.collapsibleBound = "1";
      el.classList.add("journal-timeline-collapsible");
      const arrow = document.createElement("span");
      arrow.className = "journal-timeline-collapse-arrow";
      el.prepend(arrow);
      this.syncHeadingArrow(el);
      el.addEventListener("click", () => {
        el.classList.toggle("is-collapsed");
        this.syncHeadingArrow(el);
        this.updateHeadingsVisibility();
      });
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
        if (hiddenDepth > 0) {
          el.style.display = "none";
        } else {
          el.style.display = "";
          if (el.classList.contains("is-collapsed")) hiddenDepth = level;
        }
      } else {
        el.style.display = hiddenDepth > 0 ? "none" : "";
      }
    }
  }

  async goHome() {
    try {
      const leaf = await this.plugin.activateView();
      if (leaf?.view instanceof TimelineView && leaf.view.renderer) {
        await leaf.view.renderer.resetToHome();
        return;
      }
    } catch (error) {
      reportError("goHome failed", error, null);
    }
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
    const dateStr = m.format("YYYY-MM-DD");
    const timeStr = m.format("HHmmss");
    const dateTimeStr = m.format("YYYY-MM-DD HH:mm:ss");
    const folder = stripSlashes(this.plugin.settings.exportFolder) || this.plugin.getDailyNotesFolder() || "";
    const vars = {
      title: filterValue && filterValue !== "全部" ? filterValue : "时间轴视图",
      date: dateStr,
      time: timeStr,
      datetime: `${dateStr.replace(/-/g, "")}${timeStr}`,
      year: m.format("YYYY"),
      month: m.format("MM"),
      day: m.format("DD"),
      count: String(entries.length),
      folder: folder ? folder.split("/").pop() : "",
      filter: filterValue || "全部"
    };
    const template = this.plugin.settings.exportNameTemplate || "{{title}}-{{datetime}}";
    const base = (template
      .replace(/\{\{(\w+)\}\}/g, (match, key) => (Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : match))
      .trim()
      .replace(/[\\:*?"<>|]/g, "-")
      .replace(/\.md$/, "")) || `${EXPORT_PREFIX}${vars.datetime}`;
    let path = folder ? `${folder}/${base}.md` : `${base}.md`;
    let idx = 1;
    while (this.app.vault.getAbstractFileByPath(path)) {
      path = folder ? `${folder}/${base}-${idx++}.md` : `${base}-${idx++}.md`;
    }
    const lines = [`> **${vars.title}**`, `> 导出时间：${dateTimeStr} · 共 ${entries.length} 条`, ""];
    let lastYear = null, lastMonth = null, lastDate = null;
    for (const entry of entries) {
      const year = entry.date.slice(0, 4);
      if (year !== lastYear) { lines.push(`# ${year}`, ""); lastYear = year; lastMonth = null; lastDate = null; }
      if (entry.month !== lastMonth) { lines.push(`## ${entry.month}`, ""); lastMonth = entry.month; lastDate = null; }
      if (entry.date !== lastDate) { lines.push(`### ${entry.date}`, ""); lastDate = entry.date; }
      lines.push(`#### ${entry.time}`, "", entry.text, "");
    }
    try {
      const file = await this.app.vault.create(path, lines.join("\n"));
      await this.app.workspace.getLeaf(true).openFile(file);
      new Notice("已导出：" + path);
    } catch (error) {
      reportError("export failed", error, "导出失败");
    }
  }
}

// ==================== 5. 视图与设置页 ====================
class TimelineView extends ItemView {
  constructor(leaf, plugin) { super(leaf); this.plugin = plugin; this.renderer = null; }
  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return "时间轴视图"; }
  getIcon() { return "git-branch"; }
  async onOpen() {
    this.renderer = new TimelineRenderer(this.plugin, this.contentEl, { live: true });
    await this.renderer.mount();
  }
  async onClose() {
    if (this.renderer) { await this.renderer.unmount(); this.renderer = null; }
  }
  async applyExternalFilter(filter) {
    if (this.renderer) await this.renderer.applyExternalFilter(filter);
  }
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
        e.preventDefault();
        e.stopPropagation();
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
    new Setting(containerEl)
      .setName(name)
      .setDesc(desc)
      .addToggle((t) => t.setValue(!!this.plugin.settings[key]).onChange(async (v) => {
        this.plugin.settings[key] = !!v;
        await this.plugin.saveSettings();
        if (onChanged) await onChanged(!!v);
      }));
  }

  renderQuickFilterRows(containerEl, onChanged) {
    containerEl.empty();
    const quickFilters = this.plugin.settings.quickFilters || [];
    quickFilters.forEach((filter, index) => {
      const moveFilter = async (offset) => {
        const filters = this.plugin.settings.quickFilters;
        const destination = index + offset;
        if (destination < 0 || destination >= filters.length) return;
        [filters[index], filters[destination]] = [filters[destination], filters[index]];
        await this.plugin.saveSettings();
        this.plugin.refreshQuickFiltersUI();
        this.renderQuickFilterRows(containerEl, onChanged);
        onChanged?.();
      };
      const setting = new Setting(containerEl)
        .setName(`快捷筛选 ${index + 1}`)
        .setDesc("配置名称和搜索内容。")
        .addText((text) => {
          text.setPlaceholder("显示名称").setValue(filter.name).onChange(async (value) => {
            filter.name = value;
            await this.plugin.saveSettings();
            this.plugin.refreshQuickFiltersUI();
          });
          text.inputEl.setAttribute("aria-label", `快捷筛选 ${index + 1} 显示名称`);
          text.inputEl.addClass("journal-settings-quick-filter-name");
        })
        .addText((text) => {
          text.setPlaceholder("搜索内容").setValue(filter.query).onChange(async (value) => {
            filter.query = value;
            await this.plugin.saveSettings();
            this.plugin.refreshQuickFiltersUI();
          });
          text.inputEl.setAttribute("aria-label", `快捷筛选 ${index + 1} 搜索内容`);
          text.inputEl.addClass("journal-settings-quick-filter-query");
        })
        .addButton((button) => button.setButtonText("↑").setTooltip("上移").setDisabled(index === 0).onClick(() => moveFilter(-1)))
        .addButton((button) => button.setButtonText("↓").setTooltip("下移").setDisabled(index === quickFilters.length - 1).onClick(() => moveFilter(1)))
        .addButton((button) => button.setButtonText("移除").setWarning().onClick(async () => {
          this.plugin.settings.quickFilters.splice(index, 1);
          await this.plugin.saveSettings();
          this.plugin.refreshQuickFiltersUI();
          this.renderQuickFilterRows(containerEl, onChanged);
          onChanged?.();
        }));
      setting.settingEl.addClass("journal-settings-quick-filter-row");
    });
  }

  display() {
    const { containerEl: rootEl } = this;
    const scrollPositions = [];
    for (let el = rootEl; el; el = el.parentElement) {
      if (el.scrollTop > 0) scrollPositions.push([el, el.scrollTop]);
    }
    const windowScrollY = window.scrollY;
    rootEl.empty();

    const tabs = [["display", "视图与显示"], ["filters", "筛选抽屉"], ["export", "导出与反馈"]];
    const tabNav = rootEl.createDiv({ cls: "journal-settings-tabs" });
    tabNav.setAttribute("role", "tablist");
    tabNav.setAttribute("aria-label", "Journal Flow 设置分类");
    const tabButtons = {};
    const panels = {};
    tabs.forEach(([id, label]) => {
      const button = tabNav.createEl("button", { text: label, cls: "journal-settings-tab" });
      button.type = "button";
      button.setAttribute("role", "tab");
      button.id = `journal-flow-settings-tab-${id}`;
      const panel = rootEl.createDiv({ cls: "journal-settings-panel" });
      panel.setAttribute("role", "tabpanel");
      panel.id = `journal-flow-settings-panel-${id}`;
      button.setAttribute("aria-controls", panel.id);
      panel.setAttribute("aria-labelledby", button.id);
      tabButtons[id] = button;
      panels[id] = panel;
    });
    if (!tabs.some(([id]) => id === this.activeSettingsTab)) this.activeSettingsTab = "display";
    const updateActiveTab = () => {
      tabs.forEach(([id]) => {
        const active = id === this.activeSettingsTab;
        tabButtons[id].classList.toggle("is-active", active);
        tabButtons[id].setAttribute("aria-selected", String(active));
        tabButtons[id].tabIndex = active ? 0 : -1;
        panels[id].hidden = !active;
      });
    };
    tabs.forEach(([id]) => {
      tabButtons[id].onclick = () => { this.activeSettingsTab = id; updateActiveTab(); };
    });
    updateActiveTab();

    const displayEl = panels.display;
    const filtersEl = panels.filters;
    const exportEl = panels.export;

    displayEl.createEl("h3", { text: "时间轴" });
    new Setting(displayEl)
      .setName("读取标题")
      .setDesc("只读取该 Markdown 标题下的时间块；输入完整标题（如 ## Memos），并包含其子标题内容。")
      .addText((text) => text
        .setPlaceholder("## Memos")
        .setValue(this.plugin.settings.timelineReadHeading)
        .onChange(async (value) => {
          this.plugin.settings.timelineReadHeading = value.trim();
          await this.plugin.saveSettings();
          await this.plugin.refreshTimelineSourceSettings();
        }));

    new Setting(displayEl)
      .setName("时间轴默认显示范围")
      .setDesc("主页显示所选天数内的记录；搜索和筛选仍查询全部历史。")
      .addDropdown((d) => {
        HISTORY_DAYS_OPTIONS.forEach((days) => d.addOption(String(days), `最近 ${days} 天`));
        d.addOption("0", "全部历史");
        d.setValue(String(this.plugin.settings.timelineRecentDays));
        d.onChange(async (v) => {
          this.plugin.settings.timelineRecentDays = Number(v);
          await this.plugin.saveSettings();
          this.plugin.refreshArchiveUI();
        });
      });

    this.addToggleSetting(displayEl, "启动时打开时间轴", "启动 Obsidian 后自动打开时间轴视图。", "autoOpenOnStartup");

    displayEl.createEl("h3", { text: "编辑行为" });
    new Setting(displayEl)
      .setName("插入时间卡片的位置")
      .setDesc("可插入到读取标题的开头或读取标题末尾。")
      .addDropdown((dropdown) => dropdown
        .addOption("heading_start", "读取标题开头")
        .addOption("heading_end", "读取标题末尾")
        .setValue(this.plugin.settings.timeBlockInsertPosition)
        .onChange(async (value) => {
          this.plugin.settings.timeBlockInsertPosition = ["heading_start", "heading_end"].includes(value)
            ? value
            : DEFAULT_SETTINGS.timeBlockInsertPosition;
          await this.plugin.saveSettings();
        }));
    this.addToggleSetting(displayEl, "保护时间戳不被编辑", "锁定行首时间戳以避免误改；删除整块时间卡片仍可用。关闭后仍会高亮。", "journalFlowReadonlyTimestamps");
    this.addToggleSetting(displayEl, "日记回车自动缩进", "仅对读取标题范围内的日记生效：回车、粘贴、快速追加和插入时间块的正文按缩进规则处理；标题之外保持原格式，时间戳不缩进。", "autoIndentJournalLines");

    displayEl.createEl("h3", { text: "布局与外观" });
    this.addToggleSetting(displayEl, "限制代码块高度", "嵌入时间轴限高 60vh 并在内部滚动。", "limitCodeBlockHeight", async () => this.plugin.refreshLayout());
    this.addToggleSetting(displayEl, "日期标题紧凑横向排列", "日期标题横向排列；关闭后每个日期独占一行。", "compactDateHeading", async () => this.plugin.refreshArchiveUI());
    this.addToggleSetting(displayEl, "显示卡片外边框", "显示卡片边框和阴影；关闭后仅以背景色区分。", "timeCardBorder", async () => this.plugin.refreshArchiveUI());

    displayEl.createEl("h3", { text: "移动端" });
    this.addToggleSetting(displayEl, "在侧边栏打开时间轴", "在移动端侧边栏打开时间轴；关闭则在主工作区打开。", "mobileTimelineInSidebar", async () => {
      this.app.workspace.getLeavesOfType(VIEW_TYPE).forEach((leaf) => leaf.detach());
    });

    new Setting(filtersEl)
      .setName("筛选抽屉默认状态")
      .setDesc("设置筛选抽屉的初始状态；嵌入式代码块默认以迷你状态显示。")
      .addDropdown((d) => d.addOption("full", "展开（完整工具栏）").addOption("mini", "迷你（小圆角图标）").setValue(this.plugin.settings.drawerDefaultState).onChange(async (v) => {
        this.plugin.settings.drawerDefaultState = ["full", "mini"].includes(v) ? v : "full";
        await this.plugin.saveSettings();
      }));

    filtersEl.createEl("h3", { text: "快捷筛选" });
    const quickFilterCount = () => (this.plugin.settings.quickFilters || []).length;
    const quickFilterHeader = new Setting(filtersEl)
      .setName(`已设置 ${quickFilterCount()} 个快捷筛选项`)
      .setDesc("配置名称和搜索内容，匹配正文及链接目标。");
    const quickFilterDetails = filtersEl.createEl("details", { cls: "journal-settings-quick-details" });
    const quickFilterSummary = quickFilterDetails.createEl("summary", { text: `查看已设置快捷筛选项（${quickFilterCount()}）` });
    const updateQuickFilterHeader = () => {
      quickFilterHeader.setName(`已设置 ${quickFilterCount()} 个快捷筛选项`);
      quickFilterSummary.setText(`查看已设置快捷筛选项（${quickFilterCount()}）`);
    };
    const quickFilterRowsEl = quickFilterDetails.createDiv({ cls: "journal-settings-quick-filter-list" });
    this.renderQuickFilterRows(quickFilterRowsEl, updateQuickFilterHeader);
    new Setting(quickFilterDetails).addButton((button) => button.setButtonText("添加快捷筛选").setCta().onClick(async () => {
      this.plugin.settings.quickFilters.push({ name: "", query: "" });
      await this.plugin.saveSettings();
      this.plugin.refreshQuickFiltersUI();
      this.renderQuickFilterRows(quickFilterRowsEl, updateQuickFilterHeader);
      updateQuickFilterHeader();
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
        if (count > 0) {
          header.setName(`已置顶 ${count} 个目标`);
          summary.setText(`查看已置顶目标（${count}）`);
        } else {
          details.remove();
          header.settingEl.remove();
        }
      });
    }

    filtersEl.createEl("h3", { text: "归档" });
    this.addToggleSetting(filtersEl, "启用归档功能", "可从「⋯ 更多」归档目标；归档后仅从筛选下拉框隐藏。", "archiveEnabled", async () => {
      this.plugin.refreshArchiveUI();
      this.display();
    });

    if (this.plugin.settings.archiveEnabled) {
      const archived = this.plugin.settings.archivedFilters || [];
      const descText = archived.length
        ? `已归档 ${archived.length} 个目标。展开列表可取消归档。`
        : "暂无归档目标。可在「⋯ 更多」菜单中归档当前筛选。";
      const archiveSetting = new Setting(filtersEl).setName("管理归档").setDesc(descText).addButton((b) =>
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
          if (count) {
            summary.setText(`查看已归档目标（${count}）`);
            archiveSetting.setDesc(`已归档 ${count} 个目标。展开列表可取消归档。`);
          } else {
            details.remove();
            archiveSetting.setDesc("暂无归档目标。可在「⋯ 更多」菜单中归档当前筛选。");
          }
        });
      }
    }

    exportEl.createEl("h3", { text: "导出" });
    new Setting(exportEl)
      .setName("导出文件夹")
      .setDesc("导出时间轴文件的保存目录。留空则使用“日记”核心插件配置的文件夹。")
      .addText((t) => t.setPlaceholder("日记/导出").setValue(this.plugin.settings.exportFolder || "").onChange(async (v) => {
        this.plugin.settings.exportFolder = v.trim();
        await this.plugin.saveSettings();
      }));

    new Setting(exportEl)
      .setName("文件名模板")
      .setDesc("支持：{{title}} {{date}} {{time}} {{datetime}} {{year}} {{month}} {{day}} {{count}} {{folder}} {{filter}}")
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

    const todayDailyNoteContext = this.getDailyNoteContext();
    const todayDailyNote = todayDailyNoteContext ? this.getTodayDailyNote(todayDailyNoteContext) : null;
    if (todayDailyNote) {
      try {
        this._quickCaptureIndentSnapshots.set(todayDailyNote.path, await this.app.vault.read(todayDailyNote));
      } catch (error) {
        reportError("failed to read today's daily note for quick capture indentation", error, null);
      }
    }

    this.registerEditorExtension(createTimestampProtection(this));
    this.registerMarkdownPostProcessor((el) => highlightTimestampsInReadingView(el));
    this.registerDomEvent(document, "keydown", (e) => {
      if (e.key === "Escape" || e.key === "GoBack" || e.key === "BrowserBack") this.suppressKeyboardFor(600);
      handleAutoIndentEnter(this, e);
    }, true);
    this.registerDomEvent(document, "beforeinput", (e) => handleAutoIndentBeforeInput(this, e), true);
    this.registerDomEvent(document, "paste", (e) => handleAutoIndentPaste(this, e), true);
    this.registerDomEvent(document, "focusout", (e) => {
      if (Platform.isMobile && e.target instanceof HTMLElement && e.target.closest(".cm-editor")) {
        this.suppressKeyboardFor(550);
      }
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
      this.fileCache.delete(oldPath);
      this.fileCache.delete(file.path);
      this._quickCaptureIndentSnapshots.delete(oldPath);
      this._quickCaptureIndentSnapshots.delete(file.path);
      if (file instanceof TFile) {
        this.updatePinnedFiltersForRename(file, oldPath).catch((err) =>
          reportError("update pinned filters after rename failed", err, "重命名后更新置顶失败")
        );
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
        const match = line.match(/^\s*([\w-]+)\s*[=:]\s*(.*)$/);
        if (match) cfg[match[1]] = (match[2] || "").trim();
      }
      const blockOptions = { live: false, compact: true, drawerState: cfg.drawer === "full" ? "full" : "mini" };
      if (cfg.sort === "asc" || cfg.sort === "desc") blockOptions.sort = cfg.sort;
      if (cfg.folder) blockOptions.folder = cfg.folder;
      if (cfg.exclude) blockOptions.exclude = cfg.exclude.split(/[,，]/).map((v) => v.trim()).filter(Boolean);
      const start = cfg.start ? parseBlockDateTime(cfg.start) : null;
      const end = cfg.end ? parseBlockDateTime(cfg.end) : null;
      if ((cfg.start && !start) || (cfg.end && !end)) {
        el.createEl("p", { text: "时间筛选格式无效，请使用 YYYY-MM-DD HH:mm:ss。" });
        return;
      }
      if (start && end && dateTimeKey(start.date, start.time) > dateTimeKey(end.date, end.time)) {
        el.createEl("p", { text: "时间筛选的开始时间不能晚于结束时间。" });
        return;
      }
      if (start || end) {
        blockOptions.timeRangeFilter = {
          startDate: start?.date || "",
          startTime: start?.time || "",
          endDate: end?.date || "",
          endTime: end?.time || ""
        };
      }
      const renderer = new TimelineRenderer(this, el, blockOptions);
      try {
        await renderer.mount();
      } catch (err) {
        reportError("embed render failed", err, null);
        el.createEl("p", { text: "渲染失败：" + errorMessage(err) });
        return;
      }
      if (cfg.filter) {
        const filter = cfg.filter === "无链接" || cfg.filter === "unlinked" ? UNLINKED_FILTER : cfg.filter;
        await renderer.applyExternalFilter(filter);
      }
    });

    this.registerObsidianProtocolHandler(PROTOCOL_ACTION, (params) => { void this.handleTimelineProtocol(params); });

    this.addCommand({ id: "open-journal-timeline-view", name: "打开时间轴视图", callback: () => this.activateView() });
    this.addCommand({
      id: "copy-as-obsidian-link",
      name: "复制为 MD 链接",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!(file instanceof TFile && file.extension?.toLowerCase() === "md")) return false;
        if (!checking) this.copyMarkdownLink(file);
        return true;
      }
    });
    const requireMarkdownView = () => {
      const view = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (!view) new Notice("请在 Markdown 笔记中使用此命令");
      return view;
    };
    this.addCommand({
      id: "insert-filter-link",
      name: "插入筛选链接",
      callback: () => {
        const view = requireMarkdownView();
        if (view) new InsertFilterLinkModal(this.app, this, (markdown) => view.editor.replaceSelection(markdown)).open();
      }
    });
    this.addCommand({
      id: "insert-time-filter-code",
      name: "插入筛选代码",
      callback: () => {
        const view = requireMarkdownView();
        if (!view) return;
        view.editor.replaceSelection("```" + CODE_BLOCK_LANG + "\nstart: \nend: \n```");
        new Notice("已插入筛选代码");
      }
    });
    const runInsertCard = () => this.insertTimeBlockWithActiveFilter().catch((err) =>
      reportError("insert with filter failed", err, "插入失败")
    );
    this.addCommand({ id: "insert-timestamp-with-filter", name: "插入时间卡片", icon: "calendar-plus", callback: runInsertCard });

    this.addRibbonIcon("git-branch", "时间轴视图", () => this.activateView());
    this.addRibbonIcon("calendar-plus", "插入时间卡片", runInsertCard);

    this.addSettingTab(new JournalFlowSettingTab(this.app, this));
    this.app.workspace.onLayoutReady(() => {
      void this.prepareTodayDailyNoteAtStartup();
      if (this.settings.autoOpenOnStartup) {
        this.startupViewPromise = this.activateView().catch((error) => {
          reportError("auto open failed", error, null);
          return null;
        });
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
    try {
      return await task();
    } finally {
      this._allowTimestampMutation = Math.max(0, this._allowTimestampMutation - 1);
    }
  }

  suppressKeyboardFor(duration) {
    this._suppressKeyboardUntil = Math.max(this._suppressKeyboardUntil, Date.now() + duration);
  }

  async loadSettings() {
    const loaded = (await this.loadData()) || {};
    this.settings = {};
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      this.settings[key] = Object.prototype.hasOwnProperty.call(loaded, key) ? loaded[key] : DEFAULT_SETTINGS[key];
    }
    for (const key of [
      "autoIndentJournalLines",
      "journalFlowReadonlyTimestamps",
      "limitCodeBlockHeight",
      "archiveEnabled",
      "autoOpenOnStartup",
      "mobileTimelineInSidebar",
      "compactDateHeading",
      "timeCardBorder"
    ]) {
      this.settings[key] = !!this.settings[key];
    }
    if (!["heading_start", "heading_end"].includes(this.settings.timeBlockInsertPosition)) {
      this.settings.timeBlockInsertPosition = DEFAULT_SETTINGS.timeBlockInsertPosition;
    }
    const recentDays = Number(this.settings.timelineRecentDays);
    this.settings.timelineRecentDays = recentDays === 0 || HISTORY_DAYS_OPTIONS.includes(recentDays) ? recentDays : DEFAULT_SETTINGS.timelineRecentDays;
    this.settings.pinnedFilters = Array.isArray(this.settings.pinnedFilters) ? [...new Set(this.settings.pinnedFilters.filter(Boolean))] : [];
    this.settings.quickFilters = Array.isArray(this.settings.quickFilters)
      ? this.settings.quickFilters
        .filter((filter) => filter && typeof filter === "object")
        .map((filter) => ({
          name: typeof filter.name === "string" ? filter.name : "",
          query: typeof filter.query === "string" ? filter.query : ""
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

  getTodayDailyNotePath(ctx) {
    return `${ctx.folder ? ctx.folder + "/" : ""}${ctx.expectedName}.md`;
  }

  getTodayDailyNote(ctx) {
    const file = this.app.vault.getAbstractFileByPath(this.getTodayDailyNotePath(ctx));
    return file instanceof TFile ? file : null;
  }

  async ensureFolder(folderPath) {
    const folder = stripSlashes(folderPath);
    if (!folder) return;

    let current = "";
    for (const segment of folder.split("/")) {
      if (!segment) continue;
      current = current ? current + "/" + segment : segment;
      if (this.app.vault.getAbstractFileByPath(current) instanceof TFolder) continue;
      if (typeof this.app.vault.createFolder === "function") {
        await this.app.vault.createFolder(current).catch((error) => {
          if (!this.app.vault.getAbstractFileByPath(current)) throw error;
        });
      } else if (typeof this.app.vault.adapter?.mkdir === "function") {
        await this.app.vault.adapter.mkdir(current);
      }
    }
  }

  getDailyTemplateFile(ctx) {
    const options = ctx.dailyPlugin.instance?.options || {};
    const candidates = [
      options.template,
      options.templatePath,
      options.templateFile,
      ctx.dailyPlugin.instance?.getTemplate?.(),
      ctx.dailyPlugin.instance?.template
    ].filter((value) => (typeof value === "string" && value.trim()) || value instanceof TFile);

    for (const candidate of candidates) {
      if (candidate instanceof TFile) return candidate;
    }

    const templatePlugin = this.app.internalPlugins?.getPluginById?.("templates");
    const templateOptions = templatePlugin?.instance?.options || templatePlugin?.instance?.settings || {};
    const templateFolder = stripSlashes(
      templateOptions.folder ||
      templateOptions.templates_folder ||
      templateOptions.templateFolder ||
      ""
    );

    for (let candidate of candidates) {
      candidate = stripSlashes(candidate);
      const possiblePaths = candidate.endsWith(".md")
        ? [candidate]
        : [candidate + ".md", candidate];
      if (templateFolder) possiblePaths.unshift(templateFolder + "/" + candidate + (candidate.endsWith(".md") ? "" : ".md"));

      for (const path of possiblePaths) {
        const file = this.app.vault.getAbstractFileByPath(path);
        if (file instanceof TFile) return file;
      }
    }
    return null;
  }

  renderCoreTemplate(template, ctx) {
    const date = moment();
    const title = ctx.expectedName;
    return template
      .replace(/\{\{\s*title\s*\}\}/gi, title)
      .replace(/\{\{\s*date\s*:\s*([^}]+)\}\}/gi, (_match, format) => date.format(String(format).trim()))
      .replace(/\{\{\s*time\s*:\s*([^}]+)\}\}/gi, (_match, format) => date.format(String(format).trim()))
      .replace(/\{\{\s*date\s*\}\}/gi, date.format(ctx.format || "YYYY-MM-DD"))
      .replace(/\{\{\s*time\s*\}\}/gi, date.format("HH:mm"));
  }

  async applyDailyTemplate(file, ctx) {
    const templateFile = this.getDailyTemplateFile(ctx);
    if (!templateFile) return false;

    const templater = this.app.plugins?.plugins?.["templater-obsidian"];
    const template = await this.app.vault.read(templateFile).catch((error) => {
      reportError("failed to read daily note template", error, null);
      return null;
    });
    if (typeof template !== "string") return false;

    let rendered = this.renderCoreTemplate(template, ctx);
    if (
      templater?.templater &&
      typeof templater.templater.create_running_config === "function" &&
      typeof templater.templater.parse_template === "function"
    ) {
      try {
        const runningConfig = templater.templater.create_running_config(templateFile, file, 2);
        rendered = await templater.templater.parse_template(runningConfig, template);
      } catch (error) {
        reportError("Templater template parsing failed; used core template variables", error, null);
      }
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
      const path = this.getTodayDailyNotePath(ctx);
      const file = await this.app.vault.create(path, "");
      if (!(file instanceof TFile)) throw new Error("无法创建今日日记");
      return { file, createdToday: true };
    })().finally(() => {
      this._todayDailyNoteCreationPromise = null;
    });
    return this._todayDailyNoteCreationPromise;
  }

  async prepareTodayDailyNoteAtStartup() {
    const ctx = this.getDailyNoteContext();
    if (!ctx) return null;

    try {
      const dailyNote = await this.ensureTodayDailyNoteExists();
      if (!dailyNote?.createdToday) return dailyNote;

      await this.applyDailyTemplate(dailyNote.file, ctx);
      const content = await this.app.vault.read(dailyNote.file).catch(() => null);
      if (typeof content === "string") {
        this._quickCaptureIndentSnapshots.set(dailyNote.file.path, content);
      }
      return dailyNote;
    } catch (error) {
      reportError("failed to prepare today's daily note at startup", error, null);
      return null;
    }
  }

  isInJournalFolder(path) {
    const folder = this.getDailyNotesFolder();
    return folder ? path.startsWith(folder + "/") : false;
  }

  isTodayDailyNoteFile(file) {
    if (!(file instanceof TFile) || file.extension?.toLowerCase() !== "md") return false;
    const ctx = this.getDailyNoteContext();
    return !!ctx && file.path === this.getTodayDailyNotePath(ctx);
  }

  queueQuickCaptureIndent(file) {
    if (!this.isTodayDailyNoteFile(file)) return;
    const path = file.path;
    const previousTask = this._quickCaptureIndentQueues.get(path) || Promise.resolve();
    const task = previousTask
      .then(() => this.indentQuickCaptureAppend(file))
      .catch((error) => reportError("quick capture indent failed", error, null))
      .finally(() => {
        if (this._quickCaptureIndentQueues.get(path) === task) this._quickCaptureIndentQueues.delete(path);
      });
    this._quickCaptureIndentQueues.set(path, task);
  }

  async indentQuickCaptureAppend(file) {
    const path = file.path;
    const previousContent = this._quickCaptureIndentSnapshots.get(path);
    const currentContent = await this.app.vault.read(file);
    if (typeof previousContent !== "string" || !currentContent.startsWith(previousContent) || !this.settings.autoIndentJournalLines) {
      this._quickCaptureIndentSnapshots.set(path, currentContent);
      return;
    }

    const previousLineCount = previousContent.replace(/\r\n?/g, "\n").split("\n").length - 1;
    const lines = currentContent.replace(/\r\n?/g, "\n").split("\n");
    if (!isLineInConfiguredHeadingSection(lines, previousLineCount, this.settings.timelineReadHeading)) {
      this._quickCaptureIndentSnapshots.set(path, currentContent);
      return;
    }

    const suffix = currentContent.slice(previousContent.length);
    const indentedSuffix = indentQuickCaptureBody(suffix);
    if (indentedSuffix === suffix) {
      this._quickCaptureIndentSnapshots.set(path, currentContent);
      return;
    }

    let nextContent = currentContent;
    await this.app.vault.process(file, (content) => {
      if (!content.startsWith(previousContent)) {
        nextContent = content;
        return content;
      }
      nextContent = previousContent + indentQuickCaptureBody(content.slice(previousContent.length));
      return nextContent;
    });
    this._quickCaptureIndentSnapshots.set(path, nextContent);
  }

  async ensureSourceMode(leaf) {
    const view = leaf?.view;
    if (!(view instanceof MarkdownView)) return null;
    if (view.getMode() !== "source") {
      const viewState = leaf.getViewState();
      await leaf.setViewState({ ...viewState, state: { ...(viewState.state || {}), mode: "source" } });
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    if (!view.editor) await new Promise((resolve) => setTimeout(resolve, 60));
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
    await Promise.all([...this.renderers].map((renderer) => renderer.render(true)));
  }

  refreshLayout() {
    for (const renderer of [...this.renderers]) {
      try { renderer.refreshLayout?.(); } catch (err) { reportError("refresh layout failed", err, null); }
    }
  }

  refreshArchiveUI() {
    for (const renderer of [...this.renderers]) {
      try {
        renderer._lastTargetsKey = null;
        renderer.updateFilterOptions();
        renderer.renderView();
      } catch (err) { reportError("refresh archive UI failed", err, null); }
    }
  }

  getValidQuickFilterQueries() {
    return new Set((this.settings.quickFilters || [])
      .filter((filter) => typeof filter?.query === "string" && filter.query.trim())
      .map((filter) => filter.query.trim()));
  }

  refreshQuickFiltersUI() {
    const availableQueries = this.getValidQuickFilterQueries();
    for (const renderer of [...this.renderers]) {
      try {
        const selected = renderer._quickFilterQueries;
        const remaining = selected.filter((query) => availableQueries.has(query));
        if (remaining.length !== selected.length) {
          renderer._quickFilterQueries = remaining;
          renderer.renderView();
        } else {
          renderer.renderQuickFilters();
        }
      } catch (err) { reportError("refresh quick filters failed", err, null); }
    }
  }

  sortEntries(entries, order) {
    const dir = order === "desc" ? -1 : 1;
    return entries.sort((a, b) => {
      if (a.date !== b.date) return a.date < b.date ? -dir : dir;
      if (a.time !== b.time) return a.time < b.time ? -dir : dir;
      if (a.sourcePath !== b.sourcePath) return a.sourcePath < b.sourcePath ? -1 : 1;
      return (a.line || 0) - (b.line || 0);
    });
  }

  collectAllTargetsFromViews() {
    const targets = new Set();
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      if (leaf.view instanceof TimelineView && leaf.view.renderer) {
        leaf.view.renderer._allTargets.forEach((t) => targets.add(t));
      }
    }
    if (!targets.size && this.lastKnownEntries.length) {
      for (const entry of this.lastKnownEntries) entry.linkTargets?.forEach((t) => targets.add(t));
    }
    return [...targets].sort((a, b) => a.localeCompare(b, "zh"));
  }

  _syncPinArchiveLists(pinned, archived) {
    const nextArchived = [...new Set((archived || []).filter(Boolean))];
    const archivedSet = new Set(nextArchived);
    this.settings.pinnedFilters = [...new Set((pinned || []).filter((t) => Boolean(t) && !archivedSet.has(t)))];
    this.settings.archivedFilters = nextArchived;
  }

  async togglePinnedFilter(target) {
    const pinned = [...(this.settings.pinnedFilters || [])];
    const archived = [...(this.settings.archivedFilters || [])];
    const idx = pinned.indexOf(target);
    if (idx >= 0) {
      pinned.splice(idx, 1);
    } else {
      pinned.push(target);
      const archIdx = archived.indexOf(target);
      if (archIdx >= 0) archived.splice(archIdx, 1);
    }
    this._syncPinArchiveLists(pinned, archived);
    await this.saveSettings();
  }

  async toggleArchivedFilter(target) {
    const pinned = [...(this.settings.pinnedFilters || [])];
    const archived = [...(this.settings.archivedFilters || [])];
    const idx = archived.indexOf(target);
    if (idx >= 0) archived.splice(idx, 1);
    else archived.push(target);
    this._syncPinArchiveLists(pinned, archived);
    await this.saveSettings();
    this.refreshArchiveUI();
  }

  async updatePinnedFiltersForRename(file, oldPath) {
    const oldName = oldPath.split("/").pop() || "";
    const oldBasename = oldName.replace(/\.[^.]+$/, "");
    const hasOtherOldName = this.app.vault.getFiles().some((c) => c.path !== file.path && c.basename === oldBasename);
    const newPathNoExt = file.path.replace(/\.[^/.]+$/, "");
    const oldPathNoExt = oldPath.replace(/\.[^/.]+$/, "");
    const exactPathChanges = new Map([[oldPath, file.path]]);
    if (oldPathNoExt !== oldBasename) exactPathChanges.set(oldPathNoExt, newPathNoExt);
    const nameChanges = new Map([[oldName, file.name], [oldBasename, file.basename]]);
    const pinned = this.settings.pinnedFilters || [];
    const next = pinned.map((target) => {
      let updated = exactPathChanges.get(target);
      if (updated === undefined && !hasOtherOldName) updated = nameChanges.get(target);
      return updated === undefined ? target : updated;
    });
    const deduplicated = [...new Set(next)];
    if (deduplicated.length === pinned.length && deduplicated.every((t, i) => t === pinned[i])) return;
    this.settings.pinnedFilters = deduplicated;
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
    const existingLeaves = workspace.getLeavesOfType(VIEW_TYPE);
    let leaf;
    if (Platform.isMobile && this.settings.mobileTimelineInSidebar) {
      leaf = workspace.getLeftLeaf(false) || existingLeaves[0] || workspace.getLeftLeaf(true);
      if (!leaf) throw new Error("无法创建移动端时间轴侧边栏");
      existingLeaves.forEach((l) => { if (l !== leaf) l.detach(); });
    } else {
      leaf = existingLeaves[0] || workspace.getLeaf("tab") || workspace.getLeaf(true);
    }
    if (!(Platform.isMobile && this.settings.mobileTimelineInSidebar) || !existingLeaves.includes(leaf)) {
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    workspace.revealLeaf(leaf);
    return leaf;
  }

  getActiveFilterTarget() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      if (leaf.view instanceof TimelineView && leaf.view.renderer?.filterEl) return leaf.view.renderer.filterEl.value || "";
    }
    for (const renderer of this.renderers) {
      if (renderer.filterEl && renderer.containerEl?.isConnected) return renderer.filterEl.value || "";
    }
    return "";
  }

  async insertTimeBlockWithActiveFilter() {
    const target = this.getActiveFilterTarget();
    await this.insertTimeBlock(target && target !== UNLINKED_FILTER ? `[[${target}]]` : "");
  }

  buildTimeBlockText(extra) {
    const timestamp = moment().format("HH:mm:ss");
    return this.formatInsertedTimeBlock(`- ${timestamp}`, extra || "");
  }

  formatInsertedTimeBlock(header, body) {
    const indentBodyLines = !!this.settings.autoIndentJournalLines;
    const bodyLines = String(body || "").replace(/\r\n?/g, "\n").split("\n");
    const formattedBody = bodyLines
      .map((line) => indentBodyLines ? `    ${String(line).replace(/^[ \t]+/, "")}` : String(line))
      .join("\n");
    return `${header}${formattedBody ? `\n${formattedBody}` : "\n"}`;
  }

  getTimeBlockInsertion(editor, text) {
    const lineCount = editor.lineCount();
    const beforeLine = (line) => {
      const position = { line, ch: 0 };
      return {
        position,
        insertion: `${text}\n`,
        cursorOffset: editor.posToOffset(position) + text.length
      };
    };
    const afterLine = (line) => {
      const position = { line, ch: (editor.getLine(line) || "").length };
      const insertion = `\n${text}`;
      return {
        position,
        insertion,
        cursorOffset: editor.posToOffset(position) + insertion.length
      };
    };

    const lines = Array.from({ length: lineCount }, (_value, line) => editor.getLine(line) || "");
    const section = findConfiguredHeadingSection(lines, this.settings.timelineReadHeading);
    if (!section) return null;
    if (this.settings.timeBlockInsertPosition === "heading_start") {
      return section.headingLine + 1 < lineCount
        ? beforeLine(section.headingLine + 1)
        : afterLine(section.headingLine);
    }

    let lastContentLine = section.endLine - 1;
    while (lastContentLine > section.headingLine && !lines[lastContentLine].trim()) lastContentLine--;
    return afterLine(Math.max(lastContentLine, section.headingLine));
  }

  async insertTimeBlock(extra) {
    await this.startupViewPromise;
    const dailyTarget = await this.openTodayDailyNote();
    if (!dailyTarget) return;
    const { editor, leaf } = dailyTarget;
    if (!editor) {
      new Notice("未能获取今日日记编辑器，未写入任何笔记");
      return;
    }
    const text = this.buildTimeBlockText(extra);
    const placement = this.getTimeBlockInsertion(editor, text);
    if (!placement) {
      new Notice(`未找到读取标题“${this.settings.timelineReadHeading}”，未插入时间卡片`);
      return;
    }
    if (placement.error) return new Notice(placement.error);
    const previousContent = editor.getValue();
    await this.runWithAllowedTimestampMutation(() => {
      editor.replaceRange(placement.insertion, placement.position);
    });
    if (editor.getValue() === previousContent) throw new Error("编辑器未接受插入内容（可能被只读保护拦截）");
    this._quickCaptureIndentSnapshots.set(dailyTarget.file.path, editor.getValue());
    try {
      this._suppressKeyboardUntil = 0;
      await this.focusEditorAt(editor, editor.offsetToPos(placement.cursorOffset), leaf, { focusForInput: true });
    } catch (error) {
      reportError("timestamp inserted but focus failed", error, null);
      new Notice("时间卡片已写入，但无法定位光标：" + errorMessage(error));
    }
  }

  async waitForTemplateSettled(file, maxWaitMs = 1500) {
    const start = Date.now();
    let lastContent = await this.app.vault.cachedRead(file).catch(() => "");
    let stableCount = 0;
    while (Date.now() - start < maxWaitMs) {
      await new Promise((r) => setTimeout(r, 120));
      const current = await this.app.vault.cachedRead(file).catch(() => lastContent);
      if (current === lastContent) {
        stableCount++;
        if (stableCount >= 2 && (current.length > 0 || Date.now() - start >= 480)) return current;
      } else {
        lastContent = current;
        stableCount = 0;
      }
    }
    return lastContent;
  }

  async openTodayDailyNote() {
    const ctx = this.getDailyNoteContext();
    if (!ctx) {
      new Notice("无法打开今日日记：请启用“日记”核心插件，未写入其他笔记");
      return false;
    }
    let dailyNote;
    try {
      dailyNote = await this.ensureTodayDailyNoteExists();
    } catch (error) {
      reportError("failed to create today's daily note", error, "创建今日日记失败");
      return false;
    }
    const file = dailyNote?.file;
    if (!(file instanceof TFile)) {
      new Notice("无法定位或创建今日日记");
      return false;
    }
    this._suppressKeyboardUntil = 0;
    const leaf = await this.openFileInWorkspace(file, undefined, true, false);
    if (!leaf || !(leaf.view instanceof MarkdownView)) {
      new Notice("今日日记已打开，但未获取到 Markdown 编辑器，未写入其他笔记");
      return false;
    }
    const editor = await this.ensureSourceMode(leaf);
    if (!editor) {
      new Notice("今日日记已打开，但未获取到编辑器，未写入其他笔记");
      return false;
    }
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
    let targetFile = leaf?.view?.file instanceof TFile
      ? leaf.view.file
      : activeView?.editor === editor && activeView.file instanceof TFile ? activeView.file : null;

    if (leaf) {
      await this.app.workspace.revealLeaf(leaf);
      if (!Platform.isMobile && focusForInput && this.isTodayDailyNoteFile(targetFile)) {
        await this.app.workspace.setActiveLeaf(leaf, { focus: true });
      }
      await new Promise((r) => requestAnimationFrame(r));
      const view = leaf.view;
      if (!(view instanceof MarkdownView) || !view.editor) throw new Error("目标日记编辑器不可用");
      targetEditor = view.editor;
      if (view.file instanceof TFile) targetFile = view.file;
    }

    targetEditor.setCursor(cursor);
    targetEditor.scrollIntoView({ from: cursor, to: cursor }, true);

    const allowedByNoteScope = !requireTodayDailyNote || this.isTodayDailyNoteFile(targetFile);
    const keyboardSuppressed = Platform.isMobile && Date.now() < this._suppressKeyboardUntil;
    if (focusForInput && allowedByNoteScope && !keyboardSuppressed) {
      targetEditor.focus();
      const cmDom = Platform.isMobile ? targetEditor.cm?.contentDOM : null;
      if (cmDom && document.activeElement !== cmDom) cmDom.focus({ preventScroll: true });
    }
  }

  async openFileInWorkspace(file, eState, preferActive = true, suppressKeyboard = Platform.isMobile) {
    let targetLeaf = null;
    const { workspace } = this.app;
    const activeMdView = workspace.getActiveViewOfType(MarkdownView);
    const activeLeaf = activeMdView?.leaf || workspace.getMostRecentLeaf?.() || null;
    const rootLeaves = [];
    if (Platform.isMobile) workspace.iterateRootLeaves((l) => rootLeaves.push(l));
    const isRootLeaf = (l) => !Platform.isMobile || rootLeaves.length === 0 || rootLeaves.includes(l);

    if (preferActive && activeLeaf?.view?.file?.path === file.path && isRootLeaf(activeLeaf)) targetLeaf = activeLeaf;
    workspace.iterateAllLeaves((l) => {
      if (!targetLeaf && l.view?.file?.path === file.path && isRootLeaf(l)) targetLeaf = l;
    });
    if (!targetLeaf && activeLeaf?.view?.getViewType?.() === "markdown" && isRootLeaf(activeLeaf)) targetLeaf = activeLeaf;
    if (!targetLeaf && Platform.isMobile) {
      targetLeaf = rootLeaves.find((l) => l.view?.getViewType?.() === "markdown") || null;
    }
    if (!targetLeaf) {
      targetLeaf = (Platform.isMobile ? rootLeaves[0] : null) || workspace.getLeaf("tab") || workspace.getLeaf(true);
    }
    if (Platform.isMobile && suppressKeyboard) this.suppressKeyboardFor(750);
    await targetLeaf.openFile(file, { eState });
    await workspace.revealLeaf(targetLeaf);
    if (!Platform.isMobile) {
      await workspace.setActiveLeaf(targetLeaf, { focus: false });
    } else if (suppressKeyboard) {
      this.suppressKeyboardFor(750);
    }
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
    try {
      await navigator.clipboard.writeText(text);
      new Notice(successMsg);
    } catch (error) {
      reportError("复制失败", error, "复制失败");
    }
  }

  async runInTimelineView(action, errorContext, noticePrefix) {
    try {
      const leaf = await this.activateView();
      if (leaf?.view instanceof TimelineView && leaf.view.renderer) await action(leaf.view.renderer);
    } catch (err) {
      reportError(errorContext, err, noticePrefix);
    }
  }

  async handleTimelineProtocol(params) {
    if (params?.jump === "filter-time") {
      const date = typeof params.date === "string" ? params.date : "";
      const time = typeof params.time === "string" ? params.time : "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}:\d{2}$/.test(time)) {
        return new Notice("时间筛选链接无效或缺少精确时间");
      }
      await this.runInTimelineView(
        (renderer) => renderer.applyExactTimeFilter(date, time),
        "exact time filter protocol failed",
        "按时间筛选失败"
      );
      return;
    }
    const filter = typeof params?.filter === "string" && params.filter !== "all" && params.filter !== "__all__"
      ? params.filter
      : "";
    await this.runInTimelineView(
      (renderer) => renderer.applyExternalFilter(filter),
      "protocol handler failed",
      "打开时间轴失败"
    );
  }
}

module.exports = JournalFlowPlugin;