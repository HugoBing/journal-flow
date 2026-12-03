'use strict';

const {
  Plugin, PluginSettingTab, Setting, MarkdownView, Notice, TFile, TFolder, moment,
  ItemView, MarkdownRenderer, Modal, Menu, Platform, setIcon,
} = require('obsidian');

/* ============================================================
 *  Journal Flow —— 合并版插件
 *  ------------------------------------------------------------
 *  三项功能：
 *   1. 插入时间块：在日记末尾插入 "- HH:mm:ss,"，可附带 [[链接]]
 *   2. 复制链接：将当前 Markdown 文件复制为 [名称](URL) 格式
 *   3. 日记时间轴：扫描日记中 "- hh:mm:ss" 时间块，聚合成时间轴视图，
 *                  支持筛选 / 搜索 / 置顶 / 归档 / 排序 / 导出 / 跳转原文
 * ============================================================ */

const VIEW_TYPE = 'journal-flow-view';
const CODE_BLOCK_LANG = 'journal-flow';
const EXPORT_PREFIX = '_journal-flow-export-';
const UNLINKED_FILTER = '__unlinked__';
const PROTOCOL_ACTION = 'journal-flow';
const LEGACY_DEFAULT_TITLE = '时间轴视图';
const FENCE = String.fromCharCode(96, 96, 96);
const LONG_PRESS_MS = 600;
const LONG_PRESS_MOVE_THRESHOLD = 10;

// 匹配 [[目标]]（排除 ![[]] 嵌入形式）；g flag 意味着调用方必须负责重置 lastIndex
const LINK_RE = /(?<!!)\[\[([^\]|#]+)/g;
// 匹配任务行：前缀 + 单字符状态 + ]
const TASK_LINE_RE = /^(\s*[-*+]\s+\[)([^\]\r\n])(\])/;

function normalizeTimelineContinuation(line) {
  const match = line.match(/^[ \t]*/);
  const indentation = match ? match[0] : '';
  if (!indentation) return line;

  let expandedIndentation = '';
  let column = 0;
  for (const character of indentation) {
    const spaces = character === '\t' ? 4 - (column % 4) : 1;
    expandedIndentation += ' '.repeat(spaces);
    column += spaces;
  }
  if (column < 4) return line;
  return expandedIndentation.slice(4) + line.slice(indentation.length);
}

function parseTimelineBlocks(content) {
  const lines = content.split('\n');
  const blocks = [];
  let current = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const match = line.match(/^\s*-\s*(\d{2}:\d{2}:\d{2})(.*)$/);
    if (match) {
      if (current) blocks.push(current);
      current = {
        time: match[1],
        text: (match[2] || '').replace(/^\s+/, ''),
        line: i,
        endLine: i,
        endCh: line.length,
      };
      continue;
    }
    if (!current) continue;
    current.text += '\n' + normalizeTimelineContinuation(line);
    current.endLine = i;
    current.endCh = line.length;
  }
  if (current) blocks.push(current);
  return blocks;
}

function normalizeTimeInput(value) {
  const digits = String(value || '').replace(/\D/g, '').padEnd(6, '0').slice(0, 6);
  return `${digits.slice(0, 2)}:${digits.slice(2, 4)}:${digits.slice(4, 6)}`;
}

function dateTimeKey(date, time) {
  return date.replace(/-/g, '') + normalizeTimeInput(time).replace(/:/g, '');
}

function bindLongPress(element, onLongPress, options = {}) {
  let timer = null;
  let startX = 0, startY = 0;
  let currentX = 0, currentY = 0;

  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  element.addEventListener('pointerdown', (event) => {
    if (options.onAnyPointerDown) options.onAnyPointerDown(event);
    if (event.button !== 0 || event.isPrimary === false) return;
    if (options.shouldStart && !options.shouldStart(event)) return;

    clearTimer();
    startX = currentX = event.clientX;
    startY = currentY = event.clientY;
    if (options.onPointerDown) options.onPointerDown(event);

    timer = setTimeout(() => {
      timer = null;
      if (options.isActive && !options.isActive()) return;
      onLongPress({ clientX: currentX, clientY: currentY });
    }, LONG_PRESS_MS);
  });

  element.addEventListener('pointermove', (event) => {
    currentX = event.clientX;
    currentY = event.clientY;
    if (!timer) return;
    if (Math.abs(currentX - startX) > LONG_PRESS_MOVE_THRESHOLD ||
        Math.abs(currentY - startY) > LONG_PRESS_MOVE_THRESHOLD) {
      clearTimer();
    }
  });

  const onPointerEnd = (event) => {
    clearTimer();
    if (options.onEnd) options.onEnd(event);
  };
  element.addEventListener('pointerup', onPointerEnd);
  element.addEventListener('pointercancel', onPointerEnd);
  element.addEventListener('pointerleave', onPointerEnd);
}

function bindLongPressAction(element, onClick, onLongPress) {
  let resetTimer = null;
  let longPressFired = false;

  const reportError = (err) => {
    console.error('[journal-flow] toolbar action failed', err);
    new Notice('操作失败：' + (err && err.message ? err.message : String(err)));
  };
  const invoke = (callback, event) => {
    try {
      const result = callback(event);
      if (result && typeof result.catch === 'function') result.catch(reportError);
    } catch (err) {
      reportError(err);
    }
  };
  const onPointerEnd = () => {
    if (longPressFired && !resetTimer) {
      resetTimer = setTimeout(() => {
        longPressFired = false;
        resetTimer = null;
      }, 1000);
    }
  };

  bindLongPress(element, () => {
    longPressFired = true;
    invoke(onLongPress);
  }, {
    onPointerDown: () => {
      if (resetTimer) {
        clearTimeout(resetTimer);
        resetTimer = null;
      }
      longPressFired = false;
    },
    onEnd: onPointerEnd,
  });
  element.addEventListener('contextmenu', (event) => event.preventDefault());
  element.addEventListener('click', (event) => {
    if (longPressFired) {
      event.preventDefault();
      event.stopImmediatePropagation();
      longPressFired = false;
      if (resetTimer) {
        clearTimeout(resetTimer);
        resetTimer = null;
      }
      return;
    }
    invoke(onClick, event);
  });
}

const DEFAULT_SETTINGS = {
  // ---------- 插入时间块 ----------
  switchToDailyNote: true,
  autoIndentJournalLines: false,

  // ---------- 时间轴：基础 ----------
  autoOpenOnStartup: false,
  mobileTimelineInSidebar: false,
  drawerDefaultState: 'full', // 'full' | 'mini'
  limitCodeBlockHeight: false,
  timelineRecentDays: 30,
  sortOrder: 'desc',

  // ---------- 时间轴：置顶 / 归档 ----------
  pinnedFilters: [],
  archiveEnabled: false,
  archivedFilters: [],

  // ---------- 时间轴：导出 ----------
  exportFolder: '',
  exportNameTemplate: '{{title}}-{{datetime}}',

  // ---------- 时间轴：UI ----------
  compactDateHeading: false, // false: 纵向独占一行; true: 横向排列
  timeCardBorder: true,      // 是否显示时间卡片外边框
};

const LEGACY_SETTING_KEYS = [
  'displayMode',
  'copyFormat',
  'mobileOpenInSidebar',
  'linkClickAction',
  'exportTitle',
  'exportSortOrder',
  'enableQuickStamp',
  'enableCopyUrl',
  'codeBlockNaturalScroll',
  'enableTimeClickJump',
  'timeClickJumpMode',
  'stickyToolbar',
  'stickyToolbarInCodeBlock',
  'miniFloatingGlobal',
  'toolbarStyle',
  'showAllToolbarButtons',
  'enableClickActions',
  'textClickCopy',
];

const RENDER_BATCH = 30;
const TIMELINE_HISTORY_DAYS_OPTIONS = [7, 14, 30, 60, 90, 180, 365];
const TIME_BLOCK_PREFIX = '- ';
const TIME_BLOCK_SUFFIX = ' \n    ';

function escapeMarkdownLinkText(text) {
  return String(text).replace(/[\[\]\\]/g, '\\$&');
}

function escapeMarkdownLinkUrl(url) {
  return String(url).replace(/[()]/g, (char) => (char === '(' ? '%28' : '%29'));
}

async function updateVaultFile(app, file, update) {
  if (typeof app.vault.process === 'function') {
    await app.vault.process(file, update);
  } else {
    const data = await app.vault.read(file);
    const next = update(data);
    if (next !== data) await app.vault.modify(file, next);
  }
}

function scrollLeafToLine(targetLeaf, line) {
  const view = targetLeaf?.view;
  try {
    if (view?.previewMode && typeof view.previewMode.applyScroll === 'function') {
      view.previewMode.applyScroll(line);
    } else if (view?.currentMode && typeof view.currentMode.applyScroll === 'function') {
      view.currentMode.applyScroll(line);
    } else {
      targetLeaf.setEphemeralState({ line });
    }
  } catch (_err) {
    targetLeaf.setEphemeralState({ line });
  }
}

class JournalFlowPlugin extends Plugin {
  async onload() {
    await this.loadSettings();

    this.fileCache = new Map();
    this.lastKnownEntries = [];
    this.renderers = new Set();
    this.mobileTimelineActionViews = new WeakSet();
    this._activateViewPromise = null;

    this.registerDomEvent(document, 'keydown', (evt) => this.handleAutoIndentEnter(evt), true);
    this.registerDomEvent(document, 'paste', (evt) => this.handleAutoIndentPaste(evt), true);

    this.registerEvent(this.app.vault.on('delete', (file) => {
      this.fileCache.delete(file.path);
    }));
    this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
      this.fileCache.delete(oldPath);
      this.fileCache.delete(file.path);
      if (file instanceof TFile) {
        this.updatePinnedFiltersForRename(file, oldPath).catch((err) => {
          console.error('[journal-flow] update pinned filters after rename failed', err);
          new Notice('重命名后更新置顶失败：' + (err && err.message ? err.message : String(err)));
        });
      }
    }));

    /* ---------- 功能 2：复制 Markdown 链接 ---------- */
    this.addCommand({
      id: 'copy-as-obsidian-link',
      name: '复制为 Markdown 链接',
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!this.isMarkdownFile(file)) return false;
        if (!checking) this.copyMarkdownLink(file);
        return true;
      },
    });

    this.registerEvent(
      this.app.workspace.on('file-menu', (menu, file) => {
        this.addMenuItems(menu, file);
      })
    );

    this.registerEvent(
      this.app.workspace.on('editor-menu', (menu, _editor, view) => {
        this.addMenuItems(menu, view.file);
      })
    );

    /* ---------- 功能 3：时间轴 ---------- */
    this.registerView(VIEW_TYPE, (leaf) => new TimelineView(leaf, this));

    this.registerMarkdownCodeBlockProcessor(CODE_BLOCK_LANG, async (source, el) => {
      el.addClass('journal-timeline-embed');

      // 通过给两层父容器打标记，配合 CSS 的 :has 选择器清除代码块内边距
      if (el.parentElement) el.parentElement.classList.add('journal-timeline-codeblock-wrapper');
      if (el.parentElement && el.parentElement.parentElement) {
        el.parentElement.parentElement.classList.add('journal-timeline-codeblock-wrapper');
      }

      // 先解析配置，再构造 renderer（部分配置会影响首次渲染）
      const cfg = {};
      String(source || '').split('\n').forEach((line) => {
        const m = line.match(/^\s*([\w-]+)\s*[=:]\s*(.*)$/);
        if (m) cfg[m[1]] = (m[2] || '').trim();
      });

      const blockOptions = { live: false, compact: true };
      if (cfg.sort === 'asc' || cfg.sort === 'desc') blockOptions.sort = cfg.sort;
      if (cfg.folder) blockOptions.folder = cfg.folder;
      // exclude 支持中英文逗号分隔
      if (cfg.exclude) {
        blockOptions.exclude = cfg.exclude.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
      }

      const renderer = new TimelineRenderer(this, el, blockOptions);
      try {
        await renderer.mount();
      } catch (err) {
        console.error('[journal-flow] embed render failed', err);
        el.createEl('p', { text: '渲染失败：' + (err && err.message ? err.message : String(err)) });
        return;
      }

      if (cfg.filter) {
        const raw = cfg.filter;
        const f = (raw === '无链接' || raw === 'unlinked') ? UNLINKED_FILTER : raw;
        await renderer.applyExternalFilter(f);
      }
    });

    // 自定义协议负责筛选视图和时间块精确定位；文件直达使用原生 obsidian://open。
    this.registerObsidianProtocolHandler(PROTOCOL_ACTION, (params) => {
      void this.handleTimelineProtocol(params);
    });

    this.addCommand({
      id: 'open-journal-timeline-view',
      name: '打开时间轴视图',
      callback: () => this.activateView(),
    });

    this.addCommand({
      id: 'insert-timeline-block',
      name: '插入时间轴代码块（在当前光标处）',
      editorCallback: (editor) => this.insertTimelineBlock(editor),
    });

    this.addCommand({
      id: 'insert-filter-link',
      name: '插入筛选链接（在当前光标处）',
      editorCallback: (editor) => {
        new InsertFilterLinkModal(this.app, this, (md) => {
          editor.replaceSelection(md);
        }).open();
      },
    });

    this.addRibbonIcon('git-branch', '时间轴视图', () => this.handleOpenCommand());

    // Ribbon 直接插入时间块（自动附带当前筛选链接）
    this.addRibbonIcon('calendar-plus', '插入时间块（附带当前筛选链接）', () => {
      this.insertTimeBlockWithActiveFilter().catch((err) => {
        console.error('[JournalFlow] insert with filter failed', err);
        new Notice('插入失败，详见控制台');
      });
    });

    // 命令面板入口
    this.addCommand({
      id: 'insert-timestamp-with-filter',
      name: '插入时间块（附带当前筛选链接）',
      icon: 'calendar-plus',
      checkCallback: (checking) => {
        if (!checking) {
          this.insertTimeBlockWithActiveFilter().catch((err) => {
            console.error('[JournalFlow] insert with filter failed', err);
            new Notice('插入失败，详见控制台');
          });
        }
        return true;
      },
    });

    this.addSettingTab(new JournalFlowSettingTab(this.app, this));

    this.registerEvent(this.app.workspace.on('layout-change', () => {
      this.addMobileTimelineActions();
    }));

    this.startupViewPromise = Promise.resolve();
    this.app.workspace.onLayoutReady(() => {
      this.addMobileTimelineActions();
      if (this.settings.autoOpenOnStartup) {
        this.startupViewPromise = this.activateView().catch((e) => {
          console.error('[journal-flow] auto open failed', e);
          return null;
        });
      }
    });
  }

  onunload() {
    this.app.workspace.detachLeavesOfType(VIEW_TYPE);
  }

  handleAutoIndentEnter(evt) {
    if (!this.settings.autoIndentJournalLines
      || (evt.key !== 'Enter' && evt.keyCode !== 13)
      || evt.shiftKey || evt.ctrlKey || evt.metaKey || evt.altKey
      || evt.isComposing || evt.defaultPrevented) {
      return;
    }

    const target = evt.target;
    if (!(target instanceof HTMLElement) || !target.closest('.cm-editor')) return;
    const suggestion = document.querySelector('.cm-tooltip-autocomplete, .suggestion-container');
    if (suggestion && suggestion.getClientRects().length) return;

    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    const file = view && view.file;
    if (!view || !view.editor || !file
      || !this.isInJournalFolder(file.path)) {
      return;
    }

    const cursor = view.editor.getCursor('from');
    const currentLine = view.editor.getLine(cursor.line) || '';
    const continuation = this.getAutoIndentContinuation(currentLine);

    evt.preventDefault();
    evt.stopPropagation();
    view.editor.replaceSelection('\n' + continuation);
  }

  getAutoIndentContinuation(line) {
    const match = line.match(/^([ \t]*)([-*+]|\d+[.)])([ \t]+)(?:\[([^\]\r\n])\][ \t]*)?/);
    if (!match) return '    ';

    const [, indentation, originalMarker, spacing, taskStatus] = match;
    let marker = originalMarker;
    if (/^\d+[.)]$/.test(marker)) {
      const suffix = marker.slice(-1);
      marker = String(Number(marker.slice(0, -1)) + 1) + suffix;
    }

    return indentation + marker + spacing + (taskStatus === undefined ? '' : '[ ] ');
  }

  handleAutoIndentPaste(evt) {
    if (!this.settings.autoIndentJournalLines || evt.defaultPrevented) return;

    const target = evt.target;
    if (!(target instanceof HTMLElement) || !target.closest('.cm-editor')) return;

    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    const file = view && view.file;
    if (!view || !view.editor || !file || !this.isInJournalFolder(file.path)) return;

    const clipboard = evt.clipboardData;
    if (!clipboard) return;
    const text = clipboard.getData('text/plain') || clipboard.getData('text');
    if (!text || !/[\r\n]/.test(text)) return;

    evt.preventDefault();
    evt.stopPropagation();
    const indented = text
      .split(/\r\n|\r|\n/)
      .map((line, index) => index === 0 ? line : '    ' + line)
      .join('\n');
    view.editor.replaceSelection(indented);
  }

  /* ============================================================
   *  设置读写
   * ============================================================ */
  async loadSettings() {
    const loaded = (await this.loadData()) || {};
    this.settings = Object.assign({}, DEFAULT_SETTINGS, loaded);

    this.settings.switchToDailyNote = this.settings.switchToDailyNote !== false;
    this.settings.autoIndentJournalLines = !!this.settings.autoIndentJournalLines;
    this.settings.limitCodeBlockHeight = !!this.settings.limitCodeBlockHeight;
    const recentDays = Number(this.settings.timelineRecentDays);
    this.settings.timelineRecentDays = recentDays === 0 || TIMELINE_HISTORY_DAYS_OPTIONS.includes(recentDays)
      ? recentDays
      : DEFAULT_SETTINGS.timelineRecentDays;

    let removedLegacySettings = false;
    if (Object.prototype.hasOwnProperty.call(this.settings, 'journalFolder')) {
      delete this.settings.journalFolder;
      removedLegacySettings = true;
    }

    for (const key of ['limitRenderCount', 'renderLimit']) {
      if (Object.prototype.hasOwnProperty.call(this.settings, key)) {
        delete this.settings[key];
        removedLegacySettings = true;
      }
    }

    for (const key of LEGACY_SETTING_KEYS) {
      if (Object.prototype.hasOwnProperty.call(this.settings, key)) {
        delete this.settings[key];
        removedLegacySettings = true;
      }
    }

    if (!Array.isArray(this.settings.pinnedFilters)) this.settings.pinnedFilters = [];
    if (!Array.isArray(this.settings.archivedFilters)) this.settings.archivedFilters = [];
    this.settings.archiveEnabled = !!this.settings.archiveEnabled;
    this.settings.autoOpenOnStartup = !!this.settings.autoOpenOnStartup;
    this.settings.mobileTimelineInSidebar = !!this.settings.mobileTimelineInSidebar;
    // 兼容旧版本 'collapsed' 状态，统一回退到 'full'
    if (this.settings.drawerDefaultState === 'collapsed') this.settings.drawerDefaultState = 'full';
    if (!['full', 'mini'].includes(this.settings.drawerDefaultState)) {
      this.settings.drawerDefaultState = 'full';
    }

    if (this.settings.sortOrder !== 'asc' && this.settings.sortOrder !== 'desc') this.settings.sortOrder = 'desc';

    this.settings.compactDateHeading = !!this.settings.compactDateHeading;
    this.settings.timeCardBorder = this.settings.timeCardBorder !== false;

    if (removedLegacySettings) await this.saveData(this.settings);

    console.log(
      `[JournalFlow] 设置已读取：日记核心文件夹=${this.getDailyNotesFolder() ?? '(未获取)'}, ` +
      `排序=${this.settings.sortOrder}, ` +
      `抽屉默认=${this.settings.drawerDefaultState}`
    );
  }

  getDailyNotesFolder() {
    const dailyPlugin = this.app.internalPlugins?.getPluginById?.('daily-notes');
    const folder = dailyPlugin?.instance?.options?.folder;
    if (typeof folder !== 'string') return null;
    return folder.replace(/^\/+|\/+$/g, '');
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  async reloadSettingsAndRefresh() {
    await this.loadSettings();
    this.fileCache.clear();
    this.refreshLayout();
    await Promise.all(Array.from(this.renderers, (renderer) => renderer.render(true)));
  }

  /* ============================================================
   *  插入时间块
   * ============================================================ */

  /**
   * 构造时间块文本。
   * @param {string} [extra] 可选的附加文本（如 "[[项目A]]"），放在时间点下一行
   */
  buildTimeBlockText(extra) {
    const ts = moment().format('HH:mm:ss');
    if (extra) return `${TIME_BLOCK_PREFIX}${ts}\n    ${extra} `;
    return `${TIME_BLOCK_PREFIX}${ts}${TIME_BLOCK_SUFFIX}`;
  }

  /**
   * 在今日日记末尾插入时间块。
   * @param {string} [extra] 同 buildTimeBlockText
   */
  async insertTimeBlock(extra) {
    let dailyTarget = null;
    if (this.settings.switchToDailyNote) {
      await this.startupViewPromise;
      dailyTarget = await this.openTodayDailyNote();
      if (dailyTarget === false) return;
    }
    const editor = dailyTarget
      ? dailyTarget.editor
      : this.app.workspace.getActiveViewOfType(MarkdownView)?.editor;
    if (editor) {
      const cursor = this.insertTimeBlockAtEnd(editor, this.buildTimeBlockText(extra));
      await this.focusEditorAt(editor, cursor, dailyTarget && dailyTarget.leaf);
    } else if (dailyTarget) {
      new Notice('未能在今日日记编辑器中插入，未写入其他笔记');
    } else {
      new Notice('当前没有打开的 Markdown 笔记');
    }
  }

  async openTodayDailyNote() {
    const dailyPlugin = this.app.internalPlugins?.getPluginById?.('daily-notes');
    if (!dailyPlugin?.enabled) {
      new Notice('未启用“日记”核心插件，仅在当前笔记操作');
      return null;
    }

    const format = dailyPlugin.instance?.getFormat
      ? dailyPlugin.instance.getFormat()
      : (dailyPlugin.instance?.options?.format || 'YYYY-MM-DD');
    const expectedName = moment().format(format);
    const folder = this.getDailyNotesFolder();

    let file = this.app.vault.getMarkdownFiles().find(
      (f) => f.basename === expectedName && (!folder || f.path.startsWith(folder + '/'))
    );

    if (!file) {
      if (typeof dailyPlugin.instance?.createDailyNote === 'function') {
        file = await dailyPlugin.instance.createDailyNote(moment());
      } else {
        const path = (folder ? folder + '/' : '') + expectedName + '.md';
        file = await this.app.vault.create(path, '');
      }
    }

    if (!(file instanceof TFile)) {
      new Notice('无法定位或创建今日日记');
      return false;
    }

    const leaf = await this.openFileInWorkspace(file, { eState: { focus: true } });
    if (!leaf || !(leaf.view instanceof MarkdownView)) return null;

    const view = leaf.view;
    if (typeof view.setMode === 'function'
      && typeof view.getMode === 'function'
      && view.getMode() !== 'source') {
      await view.setMode('source');
    }
    return view.editor ? { file, leaf, editor: view.editor } : null;
  }

  // 在编辑器末尾插入时间块；若末行非空则先补一个换行
  insertTimeBlockAtEnd(editor, text) {
    const lastLine = editor.lineCount() - 1;
    const lastLineText = editor.getLine(lastLine);
    const position = lastLineText.trim() === ''
      ? { line: lastLine, ch: 0 }
      : { line: lastLine, ch: lastLineText.length };
    const insertion = lastLineText.trim() === '' ? text : '\n' + text;
    const cursorOffset = editor.posToOffset(position) + insertion.length;
    editor.replaceRange(insertion, position);
    return editor.offsetToPos(cursorOffset);
  }

  async focusEditorAt(editor, cursor, leaf) {
    let targetEditor = editor;
    if (leaf) {
      const workspace = this.app.workspace;
      if (workspace.activeLeaf !== leaf) {
        await workspace.revealLeaf(leaf);
        workspace.setActiveLeaf(leaf, { focus: true });
      }
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const view = leaf.view;
      if (!(view instanceof MarkdownView) || !view.editor) {
        throw new Error('目标日记编辑器不可用');
      }
      targetEditor = view.editor;
    }

    targetEditor.setCursor(cursor);
    targetEditor.scrollIntoView({ from: cursor, to: cursor }, true);
    targetEditor.focus();

    if (Platform.isMobile) {
      await new Promise((r) => setTimeout(r, 0));
      const editorDom = targetEditor.cm?.dom;
      if (editorDom && !editorDom.contains(document.activeElement)) {
        targetEditor.focus();
      }
    }
  }

  /* ============================================================
   *  功能 2：复制 Markdown 链接
   * ============================================================ */
  isMarkdownFile(file) {
    return file instanceof TFile && file.extension?.toLowerCase() === 'md';
  }

  addMenuItems(menu, file) {
    if (!this.isMarkdownFile(file)) return;

    menu.addItem((item) =>
      item.setTitle('复制为 Markdown 链接').setIcon('link').onClick(() => this.copyMarkdownLink(file))
    );
  }

  buildUrl(file) {
    return this.buildNativeOpenUrl(file.path);
  }

  buildNativeOpenUrl(filePath) {
    const vaultName = this.app.vault.getName();
    const normalizedPath = String(filePath || '').replace(/\.md$/i, '');
    return `obsidian://open?vault=${encodeURIComponent(vaultName)}&file=${encodeURIComponent(normalizedPath)}`;
  }

  buildMarkdownLink(file) {
    const title = escapeMarkdownLinkText(file.basename);
    const url = escapeMarkdownLinkUrl(this.buildUrl(file));
    return `[${title}](${url})`;
  }

  copyMarkdownLink(file) {
    return this.writeClipboard(this.buildMarkdownLink(file), '已复制 Markdown 链接');
  }

  async writeClipboard(text, successMsg) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        this.legacyCopy(text);
      }
      new Notice(successMsg);
    } catch (e) {
      console.error('[JournalFlow] 复制失败', e);
      new Notice(`复制失败：${e?.message ?? e}`);
    }
  }

  // 旧版浏览器 / 无 navigator.clipboard 时的回退方案
  legacyCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    const prev = document.activeElement;
    ta.select();
    try {
      if (!document.execCommand('copy')) throw new Error('execCommand("copy") 返回 false');
    } finally {
      document.body.removeChild(ta);
      if (prev instanceof HTMLElement) prev.focus();
    }
  }

  /* ============================================================
   *  功能 3：时间轴 · 视图 / 命令 / 协议
   * ============================================================ */
  activateView() {
    if (this._activateViewPromise) return this._activateViewPromise;
    this._activateViewPromise = this.openTimelineView().finally(() => {
      this._activateViewPromise = null;
    });
    return this._activateViewPromise;
  }

  async openTimelineView() {
    const { workspace } = this.app;
    const existingLeaves = workspace.getLeavesOfType(VIEW_TYPE);
    const openInMobileSidebar = Platform.isMobile && this.settings.mobileTimelineInSidebar;

    if (openInMobileSidebar) {
      const leaf = workspace.getLeftLeaf(false) || existingLeaves[0];
      if (leaf) {
        for (const existingLeaf of existingLeaves) {
          if (existingLeaf !== leaf) existingLeaf.detach();
        }
        if (!existingLeaves.includes(leaf)) {
          await leaf.setViewState({ type: VIEW_TYPE, active: true });
        }
        workspace.revealLeaf(leaf);
        return leaf;
      }

      const sidebarLeaf = workspace.getLeftLeaf(true);
      if (!sidebarLeaf) throw new Error('无法创建移动端时间轴侧边栏');
      await sidebarLeaf.setViewState({ type: VIEW_TYPE, active: true });
      workspace.revealLeaf(sidebarLeaf);
      return sidebarLeaf;
    }

    let leaf = existingLeaves[0];
    if (leaf) {
      workspace.revealLeaf(leaf);
      return leaf;
    }
    leaf = workspace.getLeaf('tab');
    if (!leaf) leaf = workspace.getLeaf(true);
    await leaf.setViewState({ type: VIEW_TYPE, active: true });
    workspace.revealLeaf(leaf);
    return leaf;
  }

  addMobileTimelineActions() {
    if (!Platform.isMobile) return;

    this.app.workspace.iterateAllLeaves((leaf) => {
      const view = leaf.view;
      if (!view || typeof view.addAction !== 'function' || this.mobileTimelineActionViews.has(view)) return;

      const actionEl = view.addAction('calendar-plus', '插入时间块 · 长按打开时间轴视图', () => {});
      bindLongPressAction(
        actionEl,
        () => this.insertTimeBlockWithActiveFilter().catch((err) => {
          console.error('[journal-flow] mobile time block insertion failed', err);
          new Notice('插入失败，详见控制台');
        }),
        () => this.handleOpenCommand().catch((err) => {
            console.error('[journal-flow] mobile timeline action failed', err);
            new Notice('打开时间轴失败，详见控制台');
        })
      );
      actionEl.addClass('journal-mobile-time-action');
      this.mobileTimelineActionViews.add(view);
    });
  }

  async handleOpenCommand() {
    await this.activateView();
  }

  insertTimelineBlock(editorArg) {
    let editor = editorArg;
    if (!editor) {
      const view = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (view) editor = view.editor;
    }
    if (!editor) {
      new Notice('请在 Markdown 笔记中使用此命令');
      return;
    }
    const cursor = editor.getCursor();
    const block = FENCE + CODE_BLOCK_LANG + '\n\n' + FENCE + '\n';
    editor.replaceRange(block, cursor);
    editor.setCursor({ line: cursor.line + 1, ch: 0 });
    new Notice('已插入时间轴代码块');
  }

  /**
   * 获取当前活跃时间轴 renderer 的筛选目标。
   * 优先侧边栏时间轴视图；回退到已挂载且可见的内嵌代码块 renderer。
   * 都没有时返回 ''（仅插入时间）。
   */
  getActiveFilterTarget() {
    // 1) 侧边栏时间轴视图优先
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      if (leaf.view instanceof TimelineView && leaf.view.renderer && leaf.view.renderer.filterEl) {
        return leaf.view.renderer.filterEl.value || '';
      }
    }
    // 2) 回退：已挂载、仍在 DOM 中的内嵌代码块
    for (const r of this.renderers) {
      if (r.filterEl && r.containerEl && r.containerEl.isConnected) {
        return r.filterEl.value || '';
      }
    }
    return '';
  }

  /**
   * 插入时间块：若当前有筛选目标（非"全部"/"无链接"）则附带 [[链接]]。
   */
  async insertTimeBlockWithActiveFilter() {
    const target = this.getActiveFilterTarget();
    const extra = (target && target !== UNLINKED_FILTER) ? `[[${target}]]` : '';
    await this.insertTimeBlock(extra);
  }

  async openFileInWorkspace(file, eState, preferActive = true) {
    let targetLeaf = null;
    const activeLeaf = this.app.workspace.activeLeaf;
    if (preferActive && activeLeaf && activeLeaf.view && activeLeaf.view.file
      && activeLeaf.view.file.path === file.path) {
      targetLeaf = activeLeaf;
    }
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (!targetLeaf && leaf.view && leaf.view.file && leaf.view.file.path === file.path) {
        targetLeaf = leaf;
      }
    });
    if (!targetLeaf) {
      if (activeLeaf && activeLeaf.view && typeof activeLeaf.view.getViewType === 'function'
        && activeLeaf.view.getViewType() === 'markdown') {
        targetLeaf = activeLeaf;
      }
    }
    if (!targetLeaf) targetLeaf = this.app.workspace.getLeaf('tab');
    if (!targetLeaf) targetLeaf = this.app.workspace.getLeaf(true);
    await targetLeaf.openFile(file, { eState });
    try { this.app.workspace.setActiveLeaf(targetLeaf, { focus: true }); } catch (_) {}
    return targetLeaf;
  }

  // 处理筛选链接和时间块精确定位链接。
  async handleTimelineProtocol(params) {
    if (params && params.jump === 'filter-time') {
      try {
        const date = typeof params.date === 'string' ? params.date : '';
        const time = typeof params.time === 'string' ? params.time : '';
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}:\d{2}$/.test(time)) {
          new Notice('时间筛选链接无效或缺少精确时间');
          return;
        }

        const leaf = await this.activateView();
        const view = leaf && leaf.view;
        if (view instanceof TimelineView && view.renderer) {
          await view.renderer.applyExactTimeFilter(date, time);
        }
      } catch (err) {
        console.error('[journal-flow] exact time filter protocol failed', err);
        new Notice('按时间筛选失败：' + (err && err.message ? err.message : String(err)));
      }
      return;
    }

    const isEntryJump = params && params.jump === 'entry';
    if (isEntryJump) {
      try {
        await this.handleEntryJumpProtocol(params);
      } catch (err) {
        console.error('[journal-flow] quote link jump failed', err);
        new Notice('引用跳转失败：' + (err && err.message ? err.message : String(err)));
      }
      return;
    }

    let filter = '';
    if (params && typeof params.filter === 'string') {
      const raw = params.filter;
      if (raw === 'all' || raw === '__all__') filter = '';
      else filter = raw;
    }
    try {
      const leaf = await this.activateView();
      const view = leaf && leaf.view;
      if (view instanceof TimelineView && view.renderer) {
        await view.renderer.applyExternalFilter(filter);
      }
    } catch (err) {
      console.error('[journal-flow] protocol handler failed', err);
      new Notice('打开时间轴失败：' + (err && err.message ? err.message : String(err)));
    }
  }

  buildEntryJumpUrl(entry) {
    const query = [
      'jump=filter-time',
      `date=${encodeURIComponent(entry.date)}`,
      `time=${encodeURIComponent(entry.time)}`,
    ].join('&');
    return escapeMarkdownLinkUrl(`obsidian://${PROTOCOL_ACTION}?${query}`);
  }

  async handleEntryJumpProtocol(params) {
    const path = typeof params.path === 'string' ? params.path : '';
    const date = typeof params.date === 'string' ? params.date : '';
    const time = typeof params.time === 'string' ? params.time : '';
    const originalLine = Number.parseInt(params.line, 10);
    if (!path || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}:\d{2}$/.test(time)) {
      new Notice('引用链接无效或缺少定位信息');
      return;
    }

    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.extension?.toLowerCase() !== 'md') {
      new Notice('找不到引用来源：' + path);
      return;
    }

    const content = await this.app.vault.read(file);
    const candidates = parseTimelineBlocks(content)
      .filter((block) => block.time === time)
      .map((block) => ({ line: block.line, text: block.text.trim() }));
    if (!candidates.length) {
      new Notice(`来源中已找不到 ${date} ${time} 的时间块`);
      return;
    }

    const signature = typeof params.sig === 'string' ? params.sig : '';
    const matching = signature
      ? candidates.filter((entry) => entry.text.replace(/\s+/g, ' ').startsWith(signature))
      : [];
    const pool = matching.length ? matching : candidates;
    pool.sort((a, b) => {
      if (!Number.isFinite(originalLine)) return a.line - b.line;
      return Math.abs(a.line - originalLine) - Math.abs(b.line - originalLine);
    });

    await this.openEntryAtLine(file, pool[0].line);
  }

  async openEntryAtLine(file, line) {
    const targetLeaf = await this.openFileInWorkspace(file, { line }, false);
    scrollLeafToLine(targetLeaf, line);
  }

  /* ============================================================
   *  时间轴 · 工具方法
   * ============================================================ */

  /**
   * 汇总所有活跃视图已扫描到的链接目标，去重后按 locale 排序返回。
   * 无活跃视图时回退到 lastKnownEntries 兜底扫描。
   * 供「归档管理」「插入筛选链接」两个模态框共用。
   * 依赖 entry 上的 linkTargets 缓存字段（parseContent 时一次性提取）。
   */
  collectAllTargetsFromViews() {
    const set = new Set();
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      if (leaf.view instanceof TimelineView && leaf.view.renderer) {
        for (const t of leaf.view.renderer._allTargets) set.add(t);
      }
    }
    if (set.size === 0 && this.lastKnownEntries.length) {
      for (const e of this.lastKnownEntries) {
        if (e.linkTargets) {
          for (const t of e.linkTargets) set.add(t);
        }
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'zh'));
  }

  isInJournalFolder(path) {
    const folder = this.getDailyNotesFolder();
    if (!folder) return false;
    return path.startsWith(folder + '/');
  }

  isFilterPinned(target) {
    return (this.settings.pinnedFilters || []).includes(target);
  }

  async togglePinnedFilter(target) {
    const list = this.settings.pinnedFilters || [];
    const idx = list.indexOf(target);
    if (idx >= 0) list.splice(idx, 1);
    else {
      list.push(target);
      const archived = this.settings.archivedFilters || [];
      const archivedIndex = archived.indexOf(target);
      if (archivedIndex >= 0) archived.splice(archivedIndex, 1);
      this.settings.archivedFilters = archived;
    }
    this.settings.pinnedFilters = list;
    await this.saveSettings();
  }

  async clearPinnedFilters() {
    this.settings.pinnedFilters = [];
    await this.saveSettings();
  }

  async updatePinnedFiltersForRename(file, oldPath) {
    const oldName = oldPath.split('/').pop() || '';
    const oldBasename = oldName.replace(/\.[^.]+$/, '');
    const hasOtherOldName = this.app.vault.getFiles().some(
      (candidate) => candidate.path !== file.path && candidate.basename === oldBasename
    );
    const newPathWithoutExtension = file.path.replace(/\.[^/.]+$/, '');
    const oldPathWithoutExtension = oldPath.replace(/\.[^/.]+$/, '');
    const exactPathChanges = new Map([[oldPath, file.path]]);
    if (oldPathWithoutExtension !== oldBasename) {
      exactPathChanges.set(oldPathWithoutExtension, newPathWithoutExtension);
    }
    const nameChanges = new Map([
      [oldName, file.name],
      [oldBasename, file.basename],
    ]);
    const pinned = this.settings.pinnedFilters || [];
    const next = [];

    for (const target of pinned) {
      let updated = exactPathChanges.get(target);
      if (updated === undefined && !hasOtherOldName) updated = nameChanges.get(target);
      next.push(updated === undefined ? target : updated);
    }

    const deduplicated = Array.from(new Set(next));
    if (deduplicated.length === pinned.length && deduplicated.every((target, i) => target === pinned[i])) return;

    this.settings.pinnedFilters = deduplicated;
    await this.saveSettings();
    this.refreshArchiveUI();
  }

  async setArchiveEnabled(enabled) {
    this.settings.archiveEnabled = !!enabled;
    await this.saveSettings();
    this.refreshArchiveUI();
  }

  async toggleArchivedFilter(target) {
    const list = this.settings.archivedFilters || [];
    const idx = list.indexOf(target);
    if (idx >= 0) list.splice(idx, 1);
    else list.push(target);
    this.settings.archivedFilters = list;
    this.removeArchivedTargetsFromPinnedFilters();
    await this.saveSettings();
    this.refreshArchiveUI();
  }

  async setArchivedFilters(list) {
    this.settings.archivedFilters = Array.from(new Set((list || []).filter(Boolean)));
    this.removeArchivedTargetsFromPinnedFilters();
    await this.saveSettings();
    this.refreshArchiveUI();
  }

  removeArchivedTargetsFromPinnedFilters() {
    const archived = new Set(this.settings.archivedFilters || []);
    this.settings.pinnedFilters = (this.settings.pinnedFilters || [])
      .filter((target) => !archived.has(target));
  }

  async clearArchivedFilters() {
    this.settings.archivedFilters = [];
    await this.saveSettings();
    this.refreshArchiveUI();
  }

  // 归档状态变化后统一刷新所有 renderer：重置 targets key → 更新下拉 → 重绘
  refreshArchiveUI() {
    for (const r of Array.from(this.renderers)) {
      try {
        r._lastTargetsKey = null;
        r.updateFilterOptions();
        r.renderView();
      } catch (e) {
        console.error('[journal-flow] refresh archive UI failed', e);
      }
    }
  }

  // 吸顶 / 自然滚动等纯布局设置变化时调用
  refreshLayout() {
    for (const r of Array.from(this.renderers)) {
      try { r.refreshLayout?.(); } catch (e) {
        console.error('[journal-flow] refresh layout failed', e);
      }
    }
  }

  sortEntries(entries, order) {
    const dir = order === 'desc' ? -1 : 1;
    entries.sort((a, b) => {
      if (a.date !== b.date) return a.date < b.date ? -dir : dir;
      if (a.time !== b.time) return a.time < b.time ? -dir : dir;
      if (a.sourcePath !== b.sourcePath) return a.sourcePath < b.sourcePath ? -1 : 1;
      return (a.line || 0) - (b.line || 0);
    });
    return entries;
  }

  async setSortOrder(order) {
    const next = order === 'asc' ? 'asc' : 'desc';
    if (this.settings.sortOrder === next) return;
    this.settings.sortOrder = next;
    await this.saveSettings();
    this.refreshAllRenderers();
  }

  trackRenderer(r) { this.renderers.add(r); }
  untrackRenderer(r) { this.renderers.delete(r); }

  refreshAllRenderers() {
    for (const r of Array.from(this.renderers)) {
      try {
        r.resortEntries();
      } catch (e) {
        console.error('[journal-flow] refresh renderer failed', e);
      }
    }
  }

  pad(n) { return n < 10 ? '0' + n : String(n); }
  formatDate(d) { return `${d.getFullYear()}-${this.pad(d.getMonth() + 1)}-${this.pad(d.getDate())}`; }
  formatTime(d) { return `${this.pad(d.getHours())}${this.pad(d.getMinutes())}${this.pad(d.getSeconds())}`; }
  formatTimestamp(d) { return `${this.formatDate(d).replace(/-/g, '')}${this.formatTime(d)}`; }
  formatDateTime(d) { return `${this.formatDate(d)} ${this.pad(d.getHours())}:${this.pad(d.getMinutes())}:${this.pad(d.getSeconds())}`; }

  buildTemplateVars(entries, now, extra) {
    now = now || new Date();
    const df = this.getDailyNotesFolder() || '';
    const lastSeg = df ? df.split('/').pop() : '';
    const filterValue = (extra && extra.filter) || '全部';

    const title = (filterValue && filterValue !== '全部') ? filterValue : LEGACY_DEFAULT_TITLE;

    const vars = {
      title,
      date: this.formatDate(now),
      time: this.formatTime(now),
      datetime: this.formatTimestamp(now),
      year: String(now.getFullYear()),
      month: this.pad(now.getMonth() + 1),
      day: this.pad(now.getDate()),
      count: String(entries.length),
      folder: lastSeg,
      filter: filterValue,
    };
    if (extra) Object.assign(vars, extra);
    return vars;
  }

  applyTemplate(tpl, vars) {
    return (tpl || '').replace(/\{\{(\w+)\}\}/g, (m, key) => {
      return Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : m;
    });
  }

  buildExportMarkdown(entries, title) {
    const now = new Date();
    const t = (title || '').trim() || LEGACY_DEFAULT_TITLE;
    const lines = [
      '> **' + t + '**',
      '> 导出时间：' + this.formatDateTime(now) + ' · 共 ' + entries.length + ' 条',
      '',
    ];

    let lastYear = null, lastMonth = null, lastDate = null;
    const n = entries.length;
    for (let i = 0; i < n; i++) {
      const e = entries[i];
      const year = e.date.slice(0, 4);
      if (year !== lastYear) {
        lines.push(`# ${year}`, '');
        lastYear = year; lastMonth = null; lastDate = null;
      }
      if (e.month !== lastMonth) {
        lines.push(`## ${e.month}`, '');
        lastMonth = e.month; lastDate = null;
      }
      if (e.date !== lastDate) {
        lines.push(`### ${e.date}`, '');
        lastDate = e.date;
      }
      lines.push(`#### ${e.time}`, '', e.text, '');
    }
    return lines.join('\n');
  }
}

/* ============================================================
 *  TimelineRenderer —— 单次时间轴渲染的完整生命周期
 *  ------------------------------------------------------------
 *  容器可来自：
 *    - TimelineView 的 contentEl（侧边栏视图，live=true）
 *    - Markdown 代码块 el（笔记内嵌，live=false，compact=true）
 *  代码块可以携带的 options：
 *    - sort   覆盖全局排序（'asc' | 'desc'）
 *    - folder 覆盖全局日记文件夹
 *    - exclude 额外排除的链接目标数组（与 filter 互斥：filter 保留，exclude 剔除）
 * ============================================================ */
class TimelineRenderer {
  constructor(plugin, containerEl, options = {}) {
    this.plugin = plugin;
    this.app = plugin.app;
    this.containerEl = containerEl;
    this.options = Object.assign({ live: true, compact: false }, options);

    this.lastEntries = [];
    this.filteredEntries = [];
    this.showAllHistory = false;
    this.timeRangeFilter = null;
    this.showIncompleteTasksOnly = false;
    // 全量链接目标缓存，供搜索 / 置顶 chip / 归档 / 设置面板复用（避免重复扫描）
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
    this._dailyFolderMissing = false;

    // 本 renderer 自己触发的写回路径 → 定时器；vault modify 事件会消费并跳过整表重绘
    this._selfModifyPaths = new Map();

    const def = plugin.settings && plugin.settings.drawerDefaultState;
    this._drawerState = (def === 'mini') ? 'mini' : 'full';

    this.drawerEl = null;
    this.toolbarEl = null;
    this.filterEl = null;
    this.statusEl = null;
    this.pinnedEl = null;
    this.drawerMiniEl = null;
    this.historyRangeBtn = null;
    this.listEl = null;

    // 搜索抽屉
    this.searchWrapEl = null;
    this.searchInputEl = null;
    this.searchResultsEl = null;
  }

  filterLabel(value) {
    if (!value) return '全部';
    if (value === UNLINKED_FILTER) return '无链接';
    return value;
  }

  getRecentHistoryCutoff() {
    return moment()
      .subtract(this.plugin.settings.timelineRecentDays - 1, 'days')
      .format('YYYY-MM-DD');
  }

  hasActiveFilters() {
    const searchQuery = (this.searchInputEl && this.searchInputEl.value || '').trim();
    return !!(
      (this.filterEl && this.filterEl.value)
      || this.timeRangeFilter
      || this.showIncompleteTasksOnly
      || searchQuery
      || (this.options.exclude && this.options.exclude.length)
    );
  }

  updateHistoryRangeButton() {
    if (!this.historyRangeBtn) return;

    const recentDays = this.plugin.settings.timelineRecentDays;
    if (this.hasActiveFilters()) {
      this.historyRangeBtn.title = '恢复默认视图';
      this.historyRangeBtn.disabled = false;
      setIcon(this.historyRangeBtn, 'home');
    } else if (recentDays === 0) {
      this.historyRangeBtn.title = '全部历史（默认时间范围）';
      this.historyRangeBtn.disabled = true;
      setIcon(this.historyRangeBtn, 'history');
    } else if (this.showAllHistory) {
      this.historyRangeBtn.title = `恢复默认范围（近${recentDays}天）`;
      this.historyRangeBtn.disabled = false;
      setIcon(this.historyRangeBtn, 'calendar');
    } else {
      this.historyRangeBtn.title = '显示全部历史';
      this.historyRangeBtn.disabled = false;
      setIcon(this.historyRangeBtn, 'history');
    }
  }

  async onHistoryRangeButtonClick() {
    if (this.hasActiveFilters()) {
      await this.goHome();
      return;
    }
    if (this.plugin.settings.timelineRecentDays === 0) return;

    this.showAllHistory = !this.showAllHistory;
    await this.renderView();
  }

  shouldLimitToRecent() {
    const searchQuery = this.searchWrapEl && !this.searchWrapEl.classList.contains('is-hidden')
      ? (this.searchInputEl?.value || '').trim()
      : '';
    return this.plugin.settings.timelineRecentDays > 0
      && !this.showAllHistory
      && !this.timeRangeFilter
      && !this.showIncompleteTasksOnly
      && !(this.filterEl && this.filterEl.value)
      && !searchQuery
      && !(this.options.exclude && this.options.exclude.length);
  }

  refreshLayout() {
    if (!this.drawerEl) return;
    this.drawerEl.classList.add('is-sticky');

    if (this.options.compact && this.containerEl) {
      const isNatural = !this.plugin.settings.limitCodeBlockHeight;
      this.containerEl.classList.toggle('is-natural-scroll', isNatural);
    }
  }

  setDrawerState(state) {
    if (!['full', 'mini'].includes(state)) return;
    this._drawerState = state;
    this.applyDrawerState();
  }

  applyDrawerState() {
    if (!this.drawerEl) return;
    this.drawerEl.classList.toggle('is-mini', this._drawerState === 'mini');
  }

  /* ---------- 迷你态按钮：单击展开 ---------- */
  bindMiniDrawerClick() {
    if (!this.drawerMiniEl) return;
    this.drawerMiniEl.addEventListener('click', () => this.setDrawerState('full'));
  }

  async mount() {
    if (this._mounted) return;
    this._mounted = true;
    this.plugin.trackRenderer(this);

    this.containerEl.empty();
    this.containerEl.addClass('journal-link-timeline-container');

    // 筛选抽屉：工具栏、置顶 chip、搜索区都位于其中，随抽屉一起吸顶
    this.drawerEl = this.containerEl.createDiv({ cls: 'journal-filter-drawer' });

    const toolbar = this.drawerEl.createDiv({ cls: 'journal-timeline-toolbar' });
    this.toolbarEl = toolbar;

    // 筛选下拉
    this.filterEl = toolbar.createEl('select');
    this.filterEl.onchange = () => {
      this.cleanupTempArchivedOptions();
      this.renderView();
    };

    // 🔍 搜索
    const searchBtn = toolbar.createEl('button');
    setIcon(searchBtn, 'search');
    searchBtn.title = '搜索时间块文本或链接目标';
    searchBtn.onclick = () => this.toggleSearch();

    // 时间范围 / 恢复默认视图
    this.historyRangeBtn = toolbar.createEl('button');
    this.updateHistoryRangeButton();
    this.historyRangeBtn.onclick = () => this.onHistoryRangeButtonClick();

    // ↻ 刷新
    const refreshBtn = toolbar.createEl('button');
    setIcon(refreshBtn, 'refresh-cw');
    refreshBtn.title = '刷新时间轴并重新读取设置';
    refreshBtn.onclick = () => {
      this.plugin.reloadSettingsAndRefresh().catch((err) => {
        console.error('[journal-flow] manual refresh failed', err);
        new Notice('刷新失败：' + (err && err.message ? err.message : String(err)));
      });
    };

    // ⋯ 更多：排序 / 折叠 / 置顶 / 归档 / 插入 / 导出
    const moreBtn = toolbar.createEl('button');
    setIcon(moreBtn, 'more-horizontal');
    moreBtn.title = '更多操作';
    moreBtn.onclick = (event) => this.showMoreMenu(event);

    // ⊟ 缩小为迷你态
    const miniBtn = toolbar.createEl('button');
    setIcon(miniBtn, 'minimize-2');
    miniBtn.title = '缩小为图标';
    miniBtn.onclick = () => this.setDrawerState('mini');

    this.statusEl = toolbar.createSpan({ cls: 'journal-timeline-status' });

    // 置顶 chip 区（与工具栏同处抽屉内一起吸顶）
    this.pinnedEl = this.drawerEl.createDiv({ cls: 'journal-timeline-pinned-filters is-empty' });

    // 搜索抽屉（默认收起，点击工具栏 🔍 展开）
    this.searchWrapEl = this.drawerEl.createDiv({ cls: 'journal-filter-search is-hidden' });
    this.searchInputEl = this.searchWrapEl.createEl('input', {
      type: 'text',
      placeholder: '搜索时间块文本或链接目标',
    });
    this.searchResultsEl = this.searchWrapEl.createDiv({ cls: 'journal-filter-search-results' });
    // 输入 debounce，避免中文拼音每次击键重建 DOM
    this.searchInputEl.oninput = () => {
      if (this._searchDebounce) clearTimeout(this._searchDebounce);
      this._searchDebounce = setTimeout(() => this.updateSearchResults(), 100);
    };

    // 迷你态展开按钮
    this.drawerMiniEl = this.drawerEl.createEl('button', { cls: 'journal-filter-drawer-mini' });
    this.drawerMiniEl.title = '单击展开筛选抽屉';
    setIcon(this.drawerMiniEl, 'filter');
    this.bindMiniDrawerClick();

    this.listEl = this.containerEl.createDiv({ cls: 'journal-timeline-content' });

    this.applyDrawerState();
    this.refreshLayout();

    if (this.options.live) {
      // 外部修改：正常刷新
      const onChange = (file) => {
        if (!file || !file.path) return;
        if (!this.plugin.isInJournalFolder(file.path)) return;
        const name = file.name || file.path.split('/').pop() || '';
        if (name.startsWith(EXPORT_PREFIX)) return;
        this.scheduleRefresh();
      };
      // 本 renderer 自写回的修改：消费标记并跳过刷新，避免整表重绘闪屏
      const onModify = (file) => {
        if (!file || !file.path) return;
        if (!this.plugin.isInJournalFolder(file.path)) return;
        const name = file.name || file.path.split('/').pop() || '';
        if (name.startsWith(EXPORT_PREFIX)) return;
        const timer = this._selfModifyPaths.get(file.path);
        if (timer) {
          clearTimeout(timer);
          this._selfModifyPaths.delete(file.path);
          return;
        }
        this.scheduleRefresh();
      };
      this._eventRefs.push(['modify', this.app.vault.on('modify', onModify)]);
      this._eventRefs.push(['create', this.app.vault.on('create', onChange)]);
      this._eventRefs.push(['delete', this.app.vault.on('delete', onChange)]);
      this._eventRefs.push(['rename', this.app.vault.on('rename', (f, oldPath) => {
        if (this.plugin.isInJournalFolder(f.path) || this.plugin.isInJournalFolder(oldPath)) {
          this.scheduleRefresh();
        }
      })]);
    }

    this._initialRenderPromise = this.render(true).catch((err) => {
      console.error('[journal-flow] initial render failed', err);
    });
  }

  async unmount() {
    if (!this._mounted) return;
    this._mounted = false;
    this.plugin.untrackRenderer(this);
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    if (this._searchDebounce) { clearTimeout(this._searchDebounce); this._searchDebounce = null; }
    for (const timer of this._selfModifyPaths.values()) {
      try { clearTimeout(timer); } catch (e) { /* ignore */ }
    }
    this._selfModifyPaths.clear();
    for (const [, ref] of this._eventRefs) {
      try { this.app.vault.offref(ref); } catch (e) { /* ignore */ }
    }
    this._eventRefs = [];
    this._pendingFilter = undefined;
    this._lastTargetsKey = null;
    this._renderToken++;
    this._drawerState = 'full';
    this.drawerMiniEl = null;
    this.toolbarEl = null;
    this.drawerEl = null;
    this.searchWrapEl = null;
    this.searchInputEl = null;
    this.searchResultsEl = null;
    this._allTargets = [];
  }

  scheduleRefresh() {
    if (this._timer) clearTimeout(this._timer);
    this._timer = setTimeout(() => { this.render(); }, 400);
  }

  /**
   * 标记本次写回为「自修改」，让 vault modify 事件跳过整表重绘。
   * @returns {number} 定时器句柄，调用方在错误分支需 clearTimeout 并自删 map 条目
   */
  _markSelfModify(path) {
    const prev = this._selfModifyPaths.get(path);
    if (prev) clearTimeout(prev);
    const guard = setTimeout(() => this._selfModifyPaths.delete(path), 3000);
    this._selfModifyPaths.set(path, guard);
    return guard;
  }

  /* ============================================================
   *  外部筛选入口（协议链接 / 代码块 filter / 搜索抽屉）
   * ============================================================ */
  async applyExternalFilter(filter) {
    if (this._initialRenderPromise) await this._initialRenderPromise;
    const wanted = filter || '';
    if (!this.filterEl) { this._pendingFilter = wanted; return; }
    const opts = Array.from(this.filterEl.options).map((o) => o.value);
    if (wanted === '' || opts.includes(wanted)) {
      this.filterEl.value = wanted;
      this.renderView();
      return;
    }
    // 已归档目标：临时加入下拉框直接应用，避免 render(true) 全量重扫
    if (wanted && this.plugin.settings.archiveEnabled
      && (this.plugin.settings.archivedFilters || []).includes(wanted)) {
      for (const opt of Array.from(this.filterEl.options)) {
        if (opt.dataset && opt.dataset.tempArchived && opt.value !== wanted) opt.remove();
      }
      const exists = Array.from(this.filterEl.options).some((o) => o.value === wanted);
      if (!exists) {
        const opt = this.filterEl.createEl('option', { value: wanted, text: wanted + '（已归档）' });
        opt.dataset.tempArchived = '1';
      }
      this.filterEl.value = wanted;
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
    if (!this.filterEl) return;

    const opts = Array.from(this.filterEl.options).map((o) => o.value);
    if (wanted === '' || opts.includes(wanted)) {
      this.filterEl.value = wanted;
      return;
    }

    if (this.plugin.settings.archiveEnabled
      && (this.plugin.settings.archivedFilters || []).includes(wanted)) {
      const opt = this.filterEl.createEl('option', { value: wanted, text: wanted + '（已归档）' });
      opt.dataset.tempArchived = '1';
      this.filterEl.value = wanted;
      return;
    }

    this.filterEl.value = '';
    new Notice('筛选目标未找到：' + (wanted === UNLINKED_FILTER ? '无链接' : wanted));
  }

  // 移除为了应用已归档筛选而临时插入的 option（当前选中项除外）
  cleanupTempArchivedOptions() {
    if (!this.filterEl) return;
    const current = this.filterEl.value;
    const toRemove = [];
    for (const opt of Array.from(this.filterEl.options)) {
      if (opt.dataset && opt.dataset.tempArchived && opt.value !== current) {
        toRemove.push(opt);
      }
    }
    for (const opt of toRemove) opt.remove();
  }

  /* ============================================================
   *  文件扫描与解析
   * ============================================================ */
  extractDate(file) {
    const m = file.basename.match(/(\d{4})-(\d{2})-(\d{2})/);
    if (m) return `${m[1]}-${m[2]}-${m[3]}`;
    const cache = this.app.metadataCache.getFileCache(file);
    if (cache && cache.frontmatter) {
      const raw = cache.frontmatter.date || cache.frontmatter.created || cache.frontmatter.day;
      if (raw instanceof Date) return raw.toISOString().slice(0, 10);
      if (raw) {
        const s = String(raw).slice(0, 10);
        if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
      }
    }
    return null;
  }

  // 从文件内容中切出 "- hh:mm:ss ..." 时间块
  parseContent(content, date, sourcePath) {
    const out = [];
    for (const b of parseTimelineBlocks(content)) {
      const text = b.text.trim();
      if (!text) continue;

      // 计算任务行在源文件中的行号，以及它们在 trim 后 text 中的行索引，
      // 用于回写源文件 + 同步内存状态（勾选任务后立即生效）
      const rawLines = text.split('\n');
      let leadingNewlines = 0;
      {
        const lead = b.text.match(/^\s*/);
        if (lead) leadingNewlines = (lead[0].match(/\n/g) || []).length;
      }
      const taskLineNumbers = [];
      const taskTextIndexes = [];
      for (let k = 0; k < rawLines.length; k++) {
        if (TASK_LINE_RE.test(rawLines[k])) {
          taskLineNumbers.push(b.line + k + leadingNewlines);
          taskTextIndexes.push(k);
        }
      }

      // 一次性提取所有 [[链接]]，缓存到 entry 上：
      //   - 供 entryHasLink / entryHasTarget / collectLinkTargets 使用（O(1) 查字段，不再每次 matchAll）
      //   - 勾选任务只改变 [ ]/[x] 状态，不影响链接集合，因此缓存不会过期
      //   - 源文件被外部修改时通过重扫 parseContent 生成新缓存
      const linkTargets = new Set();
      for (const m of text.matchAll(LINK_RE)) {
        const t = m[1].trim();
        if (t) linkTargets.add(t);
      }

      out.push({
        date,
        month: date.slice(0, 7),
        time: b.time,
        text,
        sourcePath,
        line: b.line,
        endLine: b.endLine,
        endCh: b.endCh,
        taskLineNumbers,
        taskTextIndexes,
        linkTargets,
        hasLink: linkTargets.size > 0,
      });
    }
    return out;
  }

  async getFileEntries(file, force) {
    const cached = this.plugin.fileCache.get(file.path);
    if (!force && cached && cached.mtime === file.stat.mtime && cached.size === file.stat.size) {
      return cached.entries;
    }
    let content;
    try { content = await this.app.vault.cachedRead(file); }
    catch (e) { return []; }
    const date = this.extractDate(file);
    if (!date) {
      this.plugin.fileCache.set(file.path, { mtime: file.stat.mtime, size: file.stat.size, entries: [] });
      return [];
    }
    const entries = this.parseContent(content, date, file.path);
    this.plugin.fileCache.set(file.path, { mtime: file.stat.mtime, size: file.stat.size, entries });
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
        if (child instanceof TFolder) {
          folders.push(child);
        } else if (child instanceof TFile && child.extension.toLowerCase() === 'md') {
          files.push(child);
        }
      }
    }
    return files;
  }

  async collectEntries(force) {
    // 文件夹 / 排序支持被 options 覆盖（用于代码块级配置）
    const configuredFolder = this.options.folder || this.plugin.getDailyNotesFolder();
    const folder = typeof configuredFolder === 'string'
      ? configuredFolder.replace(/^\/+|\/+$/g, '')
      : null;
    this._dailyFolderMissing = !this.options.folder && !folder;
    const order = this.options.sort || this.plugin.settings.sortOrder;

    const candidates = folder ? this.getMarkdownFilesInFolder(folder) : [];
    const files = candidates.filter((f) => !f.name.startsWith(EXPORT_PREFIX));

    const results = [];
    // 并发度 8：平衡 IO 吞吐与机械硬盘 / 网络盘的争用
    const concurrency = 8;
    let idx = 0;
    const workers = [];
    for (let w = 0; w < Math.min(concurrency, files.length); w++) {
      workers.push((async () => {
        while (idx < files.length) {
          const i = idx++;
          const entries = await this.getFileEntries(files[i], force);
          for (const e of entries) results.push(e);
        }
      })());
    }
    await Promise.all(workers);

    return this.plugin.sortEntries(results, order);
  }

  // 汇总 entry 上缓存的 linkTargets，去重后按 locale 排序
  collectLinkTargets(entries) {
    const set = new Set();
    for (const e of entries) {
      if (e.linkTargets) {
        for (const t of e.linkTargets) set.add(t);
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'zh'));
  }

  /* ============================================================
   *  筛选下拉
   * ============================================================ */
  /**
   * 重建筛选下拉。目标来源统一为 this._allTargets：
   *   - 传参时写入 _allTargets（用于 render() 后同步）
   *   - 不传时直接引用 _allTargets（其它刷新路径统一无参调用）
   */
  updateFilterOptions(targets) {
    if (!this.filterEl) return;
    if (targets !== undefined) this._allTargets = targets;
    const list = this._allTargets;

    const pinned = this.plugin.settings.pinnedFilters || [];
    const archiveEnabled = !!this.plugin.settings.archiveEnabled;
    const archivedList = archiveEnabled ? (this.plugin.settings.archivedFilters || []) : [];
    const archivedSet = new Set(archivedList);

    // 内容未变则跳过重建（避免无谓的 DOM 抖动）
    const key = list.join('\u0001')
      + '\u0002' + pinned.join('\u0001')
      + '\u0002' + (archiveEnabled ? ('A' + archivedList.slice().sort().join('\u0001')) : 'N');
    if (key === this._lastTargetsKey) return;
    this._lastTargetsKey = key;

    const pinnedSet = new Set(pinned);
    const current = this.filterEl.value;
    this.filterEl.empty();
    this.filterEl.createEl('option', { value: '', text: '全部' });

    if (!archivedSet.has(UNLINKED_FILTER)) {
      this.filterEl.createEl('option', {
        value: UNLINKED_FILTER,
        text: (pinnedSet.has(UNLINKED_FILTER) ? '★ ' : '') + '无链接',
      });
    }

    for (const t of list) {
      if (archivedSet.has(t)) continue;
      const prefix = pinnedSet.has(t) ? '★ ' : '';
      this.filterEl.createEl('option', { value: t, text: prefix + t });
    }

    for (const target of pinned) {
      if (list.includes(target) || archivedSet.has(target)) continue;
      this.filterEl.createEl('option', { value: target, text: '★ ' + target });
    }

    const opts = Array.from(this.filterEl.options).map((o) => o.value);
    if (current === UNLINKED_FILTER || (current && opts.includes(current))) {
      this.filterEl.value = current;
    } else {
      this.filterEl.value = '';
    }
  }

  // 以下三个方法全部走 entry 上的缓存字段，避免每张卡片现算正则
  entryHasLink(entry) {
    return !!entry.hasLink;
  }

  entryHasTarget(entry, target) {
    return !!(entry.linkTargets && entry.linkTargets.has(target));
  }

  entryHasIncompleteTask(entry) {
    return String(entry.text || '').split('\n').some((line) => {
      const match = line.match(TASK_LINE_RE);
      return !!match && match[2] === ' ';
    });
  }

  setTimeRangeFilter(range) {
    this.timeRangeFilter = range;
    this.renderView();
  }

  async applyExactTimeFilter(date, time) {
    this.timeRangeFilter = {
      startDate: date,
      startTime: time,
      endDate: date,
      endTime: time,
    };
    if (this.filterEl) this.filterEl.value = '';
    this.showIncompleteTasksOnly = false;
    this.resetSearch();
    if (this.searchWrapEl) this.searchWrapEl.classList.add('is-hidden');
    this.cleanupTempArchivedOptions();

    if (this.lastEntries.length && !this._rendering) {
      await this.renderView();
    } else {
      await this.render();
    }
  }

  openTimeRangeFilter() {
    new TimeRangeFilterModal(this.app, this.timeRangeFilter, (range) => {
      this.setTimeRangeFilter(range);
    }).open();
  }

  // 过滤顺序：exclude（代码块级排除）→ 日期时间范围 → 未完成任务 → 下拉筛选
  applyFilter(entries) {
    let out = entries;
    const textQuery = this.searchWrapEl && !this.searchWrapEl.classList.contains('is-hidden')
      ? (this.searchInputEl?.value || '').trim().toLowerCase()
      : '';

    const excl = this.options.exclude;
    if (excl && excl.length) {
      out = out.filter((e) => !excl.some((t) => this.entryHasTarget(e, t)));
    }

    if (this.timeRangeFilter) {
      const start = dateTimeKey(this.timeRangeFilter.startDate, this.timeRangeFilter.startTime);
      const end = dateTimeKey(this.timeRangeFilter.endDate, this.timeRangeFilter.endTime);
      out = out.filter((entry) => {
        const timestamp = dateTimeKey(entry.date, entry.time);
        return timestamp >= start && timestamp <= end;
      });
    }

    if (this.showIncompleteTasksOnly) {
      out = out.filter((entry) => this.entryHasIncompleteTask(entry));
    }

    if (textQuery) {
      out = out.filter((entry) =>
        String(entry.text || '').toLowerCase().includes(textQuery)
        || Array.from(entry.linkTargets || []).some((target) => target.toLowerCase().includes(textQuery))
      );
    }

    if (!this.filterEl) return out;
    const f = this.filterEl.value;
    if (!f) return out;
    if (f === UNLINKED_FILTER) return out.filter((e) => !this.entryHasLink(e));
    return out.filter((e) => this.entryHasTarget(e, f));
  }

  getSortOrder() {
    return this.plugin.settings.sortOrder === 'asc' ? 'asc' : 'desc';
  }

  async toggleSortOrder() {
    const next = this.getSortOrder() === 'asc' ? 'desc' : 'asc';
    await this.plugin.setSortOrder(next);
  }

  resortEntries() {
    if (!this.lastEntries.length) return;
    const order = this.options.sort || this.getSortOrder();
    this.plugin.sortEntries(this.lastEntries, order);
    this.renderView();
  }

  /* ============================================================
   *  归档 / 置顶
   * ============================================================ */
  async archiveCurrentFilter() {
    if (!this.plugin.settings.archiveEnabled) {
      new Notice('请先在设置中启用归档功能');
      return;
    }
    if (!this.filterEl) return;
    const target = this.filterEl.value;
    if (!target) {
      new Notice('“全部”是默认视图，无需归档');
      return;
    }
    await this.plugin.toggleArchivedFilter(target);
    this.filterEl.value = '';
    this.cleanupTempArchivedOptions();
    this._lastTargetsKey = null;
    this.updateFilterOptions();
    this.renderView();
    new Notice('已归档：' + this.filterLabel(target) + '（下拉框不再显示）');
  }

  async unarchiveCurrentFilter() {
    if (!this.filterEl) return;
    const target = this.filterEl.value;
    if (!target || !(this.plugin.settings.archivedFilters || []).includes(target)) return;
    await this.plugin.toggleArchivedFilter(target);
    new Notice('已取消归档：' + this.filterLabel(target));
  }

  async togglePinCurrentFilter() {
    if (!this.filterEl) return;
    const target = this.filterEl.value;
    if (!target) {
      new Notice('“全部”是默认视图，无需置顶');
      return;
    }
    await this.plugin.togglePinnedFilter(target);
    this.plugin.refreshArchiveUI();
  }

  renderPinnedFilters() {
    if (!this.pinnedEl) return;
    this.pinnedEl.empty();

    const pinned = this.plugin.settings.pinnedFilters || [];
    if (!pinned.length) {
      this.pinnedEl.addClass('is-empty');
      return;
    }
    this.pinnedEl.removeClass('is-empty');

    this.pinnedEl.createSpan({ cls: 'journal-timeline-pinned-label', text: '📌 ' });

    const available = new Set(this._allTargets);
    available.add(UNLINKED_FILTER);
    const current = this.filterEl ? this.filterEl.value : '';

    for (const target of pinned) {
      const label = this.filterLabel(target);
      const isValid = available.has(target);
      const chip = this.pinnedEl.createDiv({ cls: 'journal-timeline-chip' });
      if (target === current) chip.addClass('is-active');
      if (!isValid) chip.addClass('is-invalid');

      const labelEl = chip.createSpan({ cls: 'journal-timeline-chip-label', text: label });
      labelEl.title = isValid ? '单击切换到此筛选 · 长按打开对应文件' : '当前数据中无匹配结果';

      let longPressFired = false;

      bindLongPress(labelEl, () => {
        longPressFired = true;
        this.openPinnedFilterTarget(target);
      }, {
        onPointerDown: () => {
          longPressFired = false;
        },
        onEnd: (event) => {
          if (event.type === 'pointercancel') longPressFired = false;
        },
      });
      labelEl.addEventListener('contextmenu', (e) => e.preventDefault());

      labelEl.addEventListener('click', (e) => {
        if (longPressFired) {
          e.preventDefault();
          e.stopPropagation();
          longPressFired = false;
          return;
        }
        if (this.filterEl) this.filterEl.value = target;
        this.renderView();
      });
    }
  }

  async openPinnedFilterTarget(target) {
    if (!target || target === UNLINKED_FILTER) {
      new Notice(target === UNLINKED_FILTER ? '“无链接”没有对应文件' : '置顶目标为空');
      return;
    }

    let file = null;
    try {
      if (this.app.metadataCache && typeof this.app.metadataCache.getFirstLinkpathDest === 'function') {
        file = this.app.metadataCache.getFirstLinkpathDest(target, '');
      }
    } catch (_) {}

    if (!(file instanceof TFile)) {
      const cleanTarget = target.replace(/\.md$/i, '');
      file = this.app.vault.getMarkdownFiles().find((candidate) =>
        candidate.basename === cleanTarget
        || candidate.path.replace(/\.md$/i, '') === cleanTarget
      ) || null;
    }

    if (!(file instanceof TFile)) {
      new Notice('找不到对应文件：' + target);
      return;
    }

    try {
      await this.plugin.openFileInWorkspace(file);
    } catch (err) {
      console.error('[journal-flow] open pinned filter target failed', err);
      new Notice('打开文件失败：' + target);
    }
  }

  /* ============================================================
   *  搜索抽屉：链接目标
   * ============================================================ */
  toggleSearch() {
    if (!this.searchWrapEl) return;
    const opening = this.searchWrapEl.classList.contains('is-hidden');
    if (opening) {
      this.resetSearch();
      if (this.searchResultsEl) this.searchResultsEl.removeClass('is-hidden');
      this.searchWrapEl.classList.remove('is-hidden');
    } else {
      const hadQuery = !!(this.searchInputEl && this.searchInputEl.value);
      this.searchWrapEl.classList.add('is-hidden');
      this.resetSearch();
      if (hadQuery) this.renderView();
    }
    if (opening && this.searchInputEl) {
      try { this.searchInputEl.focus(); } catch (_) {}
    }
  }

  resetSearch() {
    if (this._searchDebounce) { clearTimeout(this._searchDebounce); this._searchDebounce = null; }
    if (this.searchInputEl) this.searchInputEl.value = '';
    if (this.searchResultsEl) this.searchResultsEl.empty();
  }

  updateSearchResults() {
    if (!this.searchResultsEl || !this.searchInputEl) return;
    const q = (this.searchInputEl.value || '').trim().toLowerCase();
    this.searchResultsEl.empty();
    this.renderView();
    if (!q) return;

    const candidates = this._allTargets.concat([UNLINKED_FILTER]);

    const archived = new Set(this.plugin.settings.archiveEnabled
      ? (this.plugin.settings.archivedFilters || []) : []);
    const pinned = new Set(this.plugin.settings.pinnedFilters || []);
    const current = this.filterEl ? this.filterEl.value : '';

    const matches = candidates.filter((t) => {
      const label = (t === UNLINKED_FILTER ? '无链接' : t).toLowerCase();
      return label.includes(q);
    });
    const textMatchCount = this.lastEntries.filter((entry) =>
      String(entry.text || '').toLowerCase().includes(q)
    ).length;

    const linkStatus = matches.length ? `链接匹配到 ${matches.length} 个` : '链接无匹配目标';
    const textStatus = textMatchCount ? `正文匹配到 ${textMatchCount} 条` : '正文无匹配结果';
    this.searchResultsEl.createDiv({
      cls: 'journal-filter-search-empty',
      text: `${linkStatus}；${textStatus}`,
    });
    if (!matches.length) return;

    // 最多展示 50 条结果，避免长列表 DOM 开销
    for (const t of matches.slice(0, 50)) {
      const item = this.searchResultsEl.createDiv({ cls: 'journal-filter-search-item' });
      if (t === current) item.addClass('is-active');
      if (archived.has(t)) item.addClass('is-archived');
      let prefix = '';
      if (pinned.has(t)) prefix += '★ ';
      if (archived.has(t)) prefix += '📦 ';
      item.textContent = prefix + (t === UNLINKED_FILTER ? '无链接' : t);
      item.onclick = () => {
        this.resetSearch();
        this.searchWrapEl.classList.add('is-hidden');
        this.applyExternalFilter(t);
      };
    }
  }

  /* ============================================================
   *  ⋯ 更多菜单：对当前筛选 / 列表视图 / 全局的分组操作
   * ============================================================ */
  showMoreMenu(e) {
    const menu = new Menu();
    const target = this.filterEl ? this.filterEl.value : '';
    const canPin = !!target;
    const pinned = canPin && this.plugin.isFilterPinned(target);
    const archived = canPin && (this.plugin.settings.archivedFilters || []).includes(target);

    menu.addItem((item) => item
      .setTitle('插入时间块')
      .setIcon('calendar-plus')
      .onClick(() => {
        this.plugin.insertTimeBlockWithActiveFilter().catch((err) => {
          console.error('[journal-flow] insert with filter failed', err);
          new Notice('插入失败，详见控制台');
        });
      }));

    menu.addSeparator();

    // —— 第一组：对当前筛选的处置 ——
    menu.addItem((item) => item
      .setTitle(pinned ? '取消置顶当前筛选' : '置顶当前筛选')
      .setIcon(pinned ? 'star' : 'star-off')
      .setDisabled(!canPin)
      .onClick(() => this.togglePinCurrentFilter()));

    if (archived || this.plugin.settings.archiveEnabled) {
      menu.addItem((item) => item
        .setTitle(archived ? '取消归档当前筛选' : '归档当前筛选')
        .setIcon(archived ? 'archive-restore' : 'archive')
        .setDisabled(!target)
        .onClick(() => archived ? this.unarchiveCurrentFilter() : this.archiveCurrentFilter()));
    }

    menu.addSeparator();

    // —— 第二组：列表视图 ——
    menu.addItem((item) => item
      .setTitle('按年月日时分秒筛选' + (this.timeRangeFilter ? '（已启用）' : ''))
      .setIcon('calendar')
      .onClick(() => this.openTimeRangeFilter()));

    menu.addItem((item) => item
      .setTitle('只看有未完成任务的卡片' + (this.showIncompleteTasksOnly ? '（已启用）' : ''))
      .setIcon('list-checks')
      .onClick(() => {
        this.showIncompleteTasksOnly = !this.showIncompleteTasksOnly;
        this.renderView();
      }));

    const order = this.getSortOrder();
    menu.addItem((item) => item
      .setTitle(order === 'asc' ? '切换为降序（新→旧）' : '切换为升序（旧→新）')
      .setIcon('arrow-up-down')
      .onClick(() => this.toggleSortOrder()));

    menu.addItem((item) => item
      .setTitle('全部展开').setIcon('chevrons-up-down')
      .onClick(() => this.setAllHeadingsCollapse('none')));
    menu.addItem((item) => item
      .setTitle('折叠到年').setIcon('chevrons-up')
      .onClick(() => this.setAllHeadingsCollapse('year')));
    menu.addItem((item) => item
      .setTitle('折叠到月').setIcon('chevrons-up')
      .onClick(() => this.setAllHeadingsCollapse('month')));
    menu.addItem((item) => item
      .setTitle('折叠到日').setIcon('chevrons-up')
      .onClick(() => this.setAllHeadingsCollapse('date')));

    // —— 第三组：全局 ——
    menu.addItem((item) => item
      .setTitle('导出时间轴')
      .setIcon('download')
      .onClick(() => this.exportTimeline()));

    menu.showAtMouseEvent(e);
  }

  /* ============================================================
   *  渲染内容内的交互绑定
   * ============================================================ */
  bindInternalLinks(el, sourcePath) {
    if (!el) return;
    const links = el.querySelectorAll('a.internal-link');
    for (const a of links) {
      if (a.dataset.journalFlowBound) continue;
      a.dataset.journalFlowBound = '1';
      a.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const href = a.getAttribute('data-href') || a.getAttribute('href');
        if (href) {
          // Ctrl/Cmd 或中键在新标签打开
          const newLeaf = e.ctrlKey || e.metaKey || e.button === 1;
          this.app.workspace.openLinkText(href, sourcePath || '', newLeaf);
        }
      });
    }
  }

  bindTaskCheckboxes(containerEl, entry) {
    if (!containerEl) return;
    const lineNumbers = entry.taskLineNumbers || [];
    if (!lineNumbers.length) return;

    const checkboxes = containerEl.querySelectorAll('input[type="checkbox"]');
    if (!checkboxes.length) return;

    const n = Math.min(checkboxes.length, lineNumbers.length);
    for (let k = 0; k < n; k++) {
      const cb = checkboxes[k];
      if (cb.dataset.journalFlowTaskBound) continue;
      cb.dataset.journalFlowTaskBound = '1';

      // Obsidian 渲染的任务复选框默认带 disabled，移除后才能交互
      cb.disabled = false;
      cb.removeAttribute('disabled');

      const taskIndex = k;
      const textIndex = (entry.taskTextIndexes && entry.taskTextIndexes[taskIndex] != null)
        ? entry.taskTextIndexes[taskIndex]
        : -1;

      cb.addEventListener('click', (e) => {
        e.stopPropagation();
        // 等浏览器完成勾选状态切换后再读取最终状态并写回源文件
        Promise.resolve().then(async () => {
          const next = cb.checked;
          try {
            const changed = await this.toggleTaskInSource(entry, entry.taskLineNumbers[taskIndex], next);
            if (!changed) {
              cb.checked = !next;
              return;
            }
            // 同步内存中的 entry.text，避免切换筛选后状态回退
            // 勾选只改 [ ] / [x] 状态，不改变 [[链接]] 集合，因此 linkTargets / hasLink 缓存无需重算
            if (textIndex >= 0) {
              const lines = entry.text.split('\n');
              if (textIndex < lines.length) {
                lines[textIndex] = lines[textIndex].replace(
                  TASK_LINE_RE,
                  (m, p1, _state, p3) => p1 + (next ? 'x' : ' ') + p3
                );
                entry.text = lines.join('\n');
              }
            }
          } catch (err) {
            cb.checked = !next;
            console.error('[journal-flow] toggle task failed', err);
            new Notice('修改任务状态失败：' + (err && err.message ? err.message : String(err)));
            return;
          }

          try {
            const card = containerEl.closest('.journal-time-card');
            if (this._activeViewRenders) {
              await this.renderView();
            } else if (this.showIncompleteTasksOnly) {
              this.filteredEntries = this.applyFilter(this.lastEntries);
              if (!this.filteredEntries.includes(entry)) {
                this.removeTimelineCard(card);
              } else if (card && card.isConnected) {
                await this.refreshTimelineCard(card, entry);
              }
            } else if (card && card.isConnected) {
              await this.refreshTimelineCard(card, entry);
            }
          } catch (err) {
            console.error('[journal-flow] refresh after task toggle failed', err);
            new Notice('任务已保存，但时间轴显示更新失败：' + (err && err.message ? err.message : String(err)));
          }
        });
      });
    }
  }

  async toggleTaskInSource(entry, sourceLine, checked) {
    const file = this.app.vault.getAbstractFileByPath(entry.sourcePath);
    if (!(file instanceof TFile)) {
      throw new Error('找不到源文件：' + entry.sourcePath);
    }

    let matchedTask = false;
    let unsupportedStatus = false;
    const update = (data) => {
      const lines = data.split('\n');
      if (sourceLine < 0 || sourceLine >= lines.length) return data;
      const line = lines[sourceLine];
      const match = line.match(TASK_LINE_RE);
      if (!match) return data;
      matchedTask = true;
      if (match[2] !== ' ' && match[2].toLowerCase() !== 'x') {
        unsupportedStatus = true;
        return data;
      }
      lines[sourceLine] = line.replace(
        TASK_LINE_RE,
        (m, p1, _state, p3) => p1 + (checked ? 'x' : ' ') + p3
      );
      return lines.join('\n');
    };

    // 标记本次修改为“自修改”，让 vault modify 事件跳过整表重绘，避免闪屏
    const guard = this._markSelfModify(entry.sourcePath);

    try {
      await updateVaultFile(this.app, file, update);
    } catch (err) {
      clearTimeout(guard);
      this._selfModifyPaths.delete(entry.sourcePath);
      throw err;
    }

    if (unsupportedStatus || !matchedTask) {
      clearTimeout(guard);
      this._selfModifyPaths.delete(entry.sourcePath);
      if (!matchedTask) throw new Error('找不到对应的任务行：' + sourceLine);
      return false;
    }
    this.plugin.fileCache.delete(entry.sourcePath);
    return true;
  }

  /* ============================================================
   *  时间点：单击跳转阅读 / 长按进入编辑
   *  ------------------------------------------------------------
   *  - 单击（≤ 600ms）：阅读模式滚动定位
   *  - 长按（> 600ms）：编辑模式光标定位到行尾
   *  - 长按 / 右键不弹「编辑/复制/删除」菜单（卡片菜单只在卡片正文区域触发）
   * ============================================================ */
  bindTimeClick(timeEl, entry) {
    timeEl.title = '单击跳转到原文 · 长按进入编辑';

    let longPressFired = false;

    bindLongPress(timeEl, () => {
      longPressFired = true;
      if (navigator.vibrate) { try { navigator.vibrate(30); } catch (_) {} }
      // 长按直达编辑模式定位（无需卡片菜单介入）
      this.jumpToSource(entry, 'edit');
    }, {
      onPointerDown: (event) => {
        // 阻止事件冒泡到卡片，确保时间点的长按只做「编辑跳转」，不弹卡片菜单
        event.stopPropagation();
        longPressFired = false;
      },
    });

    // 长按触发后浏览器仍会派发 click，此处拦截避免重复跳转
    timeEl.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (longPressFired) { longPressFired = false; return; }
      this.jumpToSource(entry);
    });

    // 时间点区域不触发卡片菜单：阻止系统右键 / 移动端长按产生的 contextmenu
    timeEl.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
  }

  /* ============================================================
   *  卡片长按 / 右键：编辑 / 复制 / 删除
   *  ------------------------------------------------------------
   *  仅作用于卡片正文区域；时间点区域由 bindTimeClick 处理，此处跳过。
   * ============================================================ */
  bindCardLongPress(cardEl, entry) {
    let suppressClickUntil = 0;
    let lastPointerType = 'mouse';
    let lastPointerDownAt = 0;

    bindLongPress(cardEl, (position) => {
      if (!cardEl.isConnected || !this._mounted) return;
      suppressClickUntil = Date.now() + 1200;
      if (navigator.vibrate) { try { navigator.vibrate(30); } catch (_) {} }
      this.showCardContextMenu(entry, position.clientX, position.clientY);
    }, {
      onAnyPointerDown: (e) => {
        lastPointerType = e.pointerType || 'mouse';
        lastPointerDownAt = Date.now();
      },
      shouldStart: (e) => {
        // 时间点区域由 bindTimeClick 处理，此处跳过，避免与其长按冲突
        return !(e.target && e.target.closest && e.target.closest('.journal-time-card-time'));
      },
    });

    // 桌面端右键也唤出菜单（时间点区域由 bindTimeClick 拦截）
    cardEl.addEventListener('contextmenu', (e) => {
      if (e.target && e.target.closest && e.target.closest('.journal-time-card-time')) return;
      e.preventDefault();
      // Touch long-press already opens the custom menu through the timer.
      if (lastPointerType !== 'mouse' && Date.now() - lastPointerDownAt <= LONG_PRESS_MS + 1000) {
        e.stopPropagation();
        return;
      }
      suppressClickUntil = Date.now() + 1200;
      this.showCardContextMenu(entry, e.clientX, e.clientY);
    });

    // 长按/右键之后，捕获阶段拦截紧随的 click，避免触发卡片内其他交互
    cardEl.addEventListener('click', (e) => {
      if (Date.now() < suppressClickUntil) {
        e.preventDefault();
        e.stopPropagation();
        suppressClickUntil = 0;
      }
    }, true);
  }

  showCardContextMenu(entry, x, y) {
    const menu = new Menu();
    menu.addItem((item) => item
      .setTitle('编辑（定位到原文）')
      .setIcon('pencil')
      .onClick(() => this.editEntry(entry)));
    menu.addItem((item) => item
      .setTitle('引用到今日日记')
      .setIcon('quote')
      .onClick(() => {
        this.quoteEntry(entry).catch((err) => {
          console.error('[journal-flow] quote entry failed', err);
          new Notice('引用失败：' + (err && err.message ? err.message : String(err)));
        });
      }));
    menu.addItem((item) => item
      .setTitle('复制内容')
      .setIcon('copy')
      .onClick(() => this.copyEntryText(entry)));
    menu.addItem((item) => item
      .setTitle('删除此时间块')
      .setIcon('trash')
      .onClick(() => this.deleteEntry(entry)));
    menu.showAtPosition({ x, y });
  }

  editEntry(entry) {
    this.jumpToSource(entry, 'edit');
  }

  async copyEntryText(entry) {
    await this.plugin.writeClipboard(entry.text || '', '已复制内容');
  }

  async quoteEntry(entry) {
    const sourceFile = this.app.vault.getAbstractFileByPath(entry.sourcePath);
    if (!(sourceFile instanceof TFile)) {
      new Notice('找不到引用来源：' + entry.sourcePath);
      return;
    }

    const sameTimeEntries = (await this.getFileEntries(sourceFile, true))
      .filter((candidate) => candidate.date === entry.date && candidate.time === entry.time);
    if (!sameTimeEntries.length) {
      new Notice(`来源中已找不到 ${entry.date} ${entry.time} 的时间块`);
      return;
    }

    const signature = String(entry.text || '').replace(/\s+/g, ' ').slice(0, 80);
    const matchingEntries = signature
      ? sameTimeEntries.filter((candidate) => candidate.text.replace(/\s+/g, ' ').startsWith(signature))
      : [];
    const candidates = matchingEntries.length ? matchingEntries : sameTimeEntries;
    candidates.sort((a, b) => Math.abs(a.line - entry.line) - Math.abs(b.line - entry.line));
    const sourceEntry = candidates[0];
    const target = await this.plugin.openTodayDailyNote();
    if (!target || target === false) return;

    const { file: targetFile, leaf, editor } = target;
    if (!(targetFile instanceof TFile) || !editor) {
      new Notice('已打开今日日记，但未获取到编辑器，无法插入引用');
      return;
    }

    const jumpUrl = this.plugin.buildEntryJumpUrl(sourceEntry);
    const quoteLines = String(sourceEntry.text || '').split('\n').map((line) => line ? `> ${line}` : '>');
    const quote = [
      `> [!quote] [${sourceEntry.date} ${sourceEntry.time}](${jumpUrl})`,
      ...quoteLines,
    ].map((line) => `    ${line}`).join('\n');

    let endLine = editor.lineCount() - 1;
    while (endLine > 0 && !editor.getLine(endLine).trim()) endLine--;
    const endLineText = editor.getLine(endLine) || '';
    const endPosition = { line: endLine, ch: endLineText.length };
    const leadingBreak = endLineText.trim() ? '\n' : '';
    const timeBlockText = this.plugin.buildTimeBlockText().replace(/\n {4}$/, '');
    const insertion = `${leadingBreak}${timeBlockText}\n${quote}\n    \n    `;
    const cursorOffset = editor.posToOffset(endPosition) + insertion.length;
    const guard = this._markSelfModify(targetFile.path);
    try {
      editor.replaceRange(insertion, endPosition);
      this.plugin.fileCache.delete(targetFile.path);
      this.scheduleRefresh();
    } catch (err) {
      clearTimeout(guard);
      this._selfModifyPaths.delete(targetFile.path);
      throw err;
    }
    try {
      const cursor = editor.offsetToPos(cursorOffset);
      await this.plugin.focusEditorAt(editor, cursor, leaf);
    } catch (err) {
      console.error('[journal-flow] failed to focus quoted daily note', err);
      new Notice('引用已写入今日日记，但无法定位光标');
      return;
    }
  }

  async deleteEntry(entry) {
    const file = this.app.vault.getAbstractFileByPath(entry.sourcePath);
    if (!(file instanceof TFile)) {
      new Notice('找不到源文件：' + entry.sourcePath);
      return;
    }

    const startLine = entry.line;
    const endLine = (typeof entry.endLine === 'number') ? entry.endLine : entry.line;

    const guard = this._markSelfModify(entry.sourcePath);

    const update = (data) => {
      const lines = data.split('\n');
      if (startLine < 0 || startLine >= lines.length) return data;
      if (endLine < startLine || endLine >= lines.length) return data;
      lines.splice(startLine, endLine - startLine + 1);
      return lines.join('\n');
    };

    try {
      await updateVaultFile(this.app, file, update);
      this.plugin.fileCache.delete(entry.sourcePath);
      new Notice('已删除时间块');
      try {
        const updated = await this.applyDeletedEntry(entry, startLine, endLine);
        if (!updated) this.scheduleRefresh();
      } catch (refreshErr) {
        console.error('[journal-flow] refresh after delete failed', refreshErr);
        new Notice('时间块已删除，但时间轴刷新失败，正在重新加载');
        this.scheduleRefresh();
      }
    } catch (err) {
      clearTimeout(guard);
      this._selfModifyPaths.delete(entry.sourcePath);
      console.error('[journal-flow] delete entry failed', err);
      new Notice('删除失败：' + (err && err.message ? err.message : String(err)));
    }
  }

  async applyDeletedEntry(entry, startLine, endLine) {
    if (this._rendering || this._activeViewRenders || !this.listEl || !this.filterEl) return false;

    const card = Array.from(this.listEl.querySelectorAll('.journal-time-card')).find(
      (el) => el.dataset.sourcePath === entry.sourcePath
        && Number(el.dataset.entryLine) === entry.line
    );
    const entryIndex = this.lastEntries.indexOf(entry);
    if (!card || entryIndex < 0) return false;

    const oldFilter = this.filterEl.value;
    const removedLines = endLine - startLine + 1;
    this.lastEntries.splice(entryIndex, 1);
    const cardsByLine = new Map(
      Array.from(this.listEl.querySelectorAll('.journal-time-card'))
        .filter((el) => el.dataset.sourcePath === entry.sourcePath)
        .map((el) => [Number(el.dataset.entryLine), el])
    );
    for (const current of this.lastEntries) {
      if (current.sourcePath !== entry.sourcePath || current.line <= endLine) continue;
      const currentCard = cardsByLine.get(current.line);
      current.line -= removedLines;
      current.endLine -= removedLines;
      current.taskLineNumbers = current.taskLineNumbers.map((line) => line - removedLines);
      if (currentCard) currentCard.dataset.entryLine = String(current.line);
    }

    this.plugin.lastKnownEntries = this.lastEntries;
    this._allTargets = this.collectLinkTargets(this.lastEntries);
    this.updateFilterOptions();
    this.renderPinnedFilters();
    this.filteredEntries = this.applyFilter(this.lastEntries);

    if (this.filterEl.value !== oldFilter) {
      await this.renderView();
      return true;
    }

    this.removeTimelineCard(card);
    return true;
  }

  removeTimelineCard(card) {
    if (!card || !this.listEl || !card.isConnected) return;
    card.remove();

    const children = Array.from(this.listEl.children);
    const headingLevel = (el) => ({ H1: 1, H2: 2, H3: 3 }[el.tagName] || 0);
    for (let i = children.length - 1; i >= 0; i--) {
      const level = headingLevel(children[i]);
      if (!level) continue;

      let hasCard = false;
      for (let j = i + 1; j < children.length; j++) {
        const nextLevel = headingLevel(children[j]);
        if (nextLevel && (level === 3 || nextLevel <= level)) break;
        if (children[j].classList.contains('journal-time-card')) {
          hasCard = true;
          break;
        }
      }
      if (!hasCard) children[i].remove();
    }

    if (!this.filteredEntries.length) {
      this.renderEmptyState();
    } else if (this.statusEl) {
      this.statusEl.setText(`${this.filteredEntries.length} 条`);
    }
  }

  async refreshTimelineCard(card, entry) {
    const textEl = card.querySelector('.journal-time-card-text');
    if (!textEl) return;
    textEl.empty();
    await this.renderMarkdown(entry.text, textEl, entry.sourcePath, entry);
  }

  async openFileInEditor(file) {
    const targetLeaf = await this.plugin.openFileInWorkspace(file);
    const view = targetLeaf.view;
    if (view && typeof view.setMode === 'function') {
      if (typeof view.getMode === 'function' && view.getMode() !== 'source') {
        await view.setMode('source');
      }
    }

    let editor = view && view.editor;
    if (!editor) {
      await new Promise((resolve) => setTimeout(resolve, 60));
      editor = view && view.editor;
    }
    return { targetLeaf, editor };
  }

  /**
   * 跳转到源文件指定行。
   * @param {object} entry      条目对象
   * @param {string} [forceMode] 'edit' 强制编辑模式；默认走阅读模式滚动定位
   */
  async jumpToSource(entry, forceMode) {
    const file = this.app.vault.getAbstractFileByPath(entry.sourcePath);
    if (!file) {
      new Notice('找不到源文件：' + entry.sourcePath);
      return null;
    }
    const endLine = (typeof entry.endLine === 'number') ? entry.endLine : entry.line;
    const endCh = (typeof entry.endCh === 'number') ? entry.endCh : 0;
    const mode = (forceMode === 'edit' || forceMode === 'preview') ? forceMode : 'preview';
    try {
      if (mode === 'edit') {
        const { targetLeaf, editor } = await this.openFileInEditor(file);
        if (editor) {
          const pos = { line: endLine, ch: endCh };
          editor.setCursor(pos);
          editor.scrollIntoView({ from: pos, to: pos }, true);
          editor.focus();
          return editor;
        } else {
          targetLeaf.setEphemeralState({ line: endLine });
          new Notice('已打开源文件，但未获取到编辑器，无法精确放到行尾');
          return null;
        }
      } else {
        const targetLeaf = await this.plugin.openFileInWorkspace(file, { line: endLine });
        scrollLeafToLine(targetLeaf, endLine);
        return null;
      }
    } catch (err) {
      console.error('[journal-flow] jump failed', err);
      new Notice('跳转失败：' + (err && err.message ? err.message : String(err)));
      return null;
    }
  }

  /* ============================================================
   *  主渲染流程
   * ============================================================ */
  async render(force) {
    if (this._rendering) { this._pendingRefresh = true; return; }
    this._rendering = true;
    const t0 = performance.now();
    try {
      if (this.statusEl) this.statusEl.setText('加载中…');
      const entries = await this.collectEntries(force);
      this.lastEntries = entries;
      this.plugin.lastKnownEntries = entries;
      // 一次全量扫描后缓存链接目标，供搜索 / 置顶 / 归档 / 设置面板复用
      this._allTargets = this.collectLinkTargets(entries);
      this.updateFilterOptions();
      this.applyPendingFilterIfAny();
      await this.renderView(t0);
    } catch (err) {
      console.error('[journal-flow]', err);
      if (this.listEl) {
        this.listEl.empty();
        this.listEl.createEl('p', { text: '渲染出错：' + (err && err.message ? err.message : String(err)) });
      }
      if (this.statusEl) this.statusEl.setText('');
    } finally {
      this._rendering = false;
      if (this._pendingRefresh) {
        this._pendingRefresh = false;
        this.scheduleRefresh();
      }
    }
  }

  async renderView(t0) {
    if (!this.filterEl || !this.listEl) return;
    this.updateHistoryRangeButton();
    this._activeViewRenders++;
    try {
      await this.renderViewContent(t0);
    } finally {
      this._activeViewRenders--;
    }
  }

  async renderViewContent(t0) {
    const token = ++this._renderToken;
    const recentCutoff = this.plugin.settings.timelineRecentDays > 0
      ? this.getRecentHistoryCutoff()
      : null;
    this.listEl.toggleClass('is-horizontal-date', !!this.plugin.settings.compactDateHeading);
    this.listEl.toggleClass('has-time-card-border', !!this.plugin.settings.timeCardBorder);
    this.listEl.addClass('click-time-enabled');
    this.renderPinnedFilters();

    const filtered = this.applyFilter(this.lastEntries);
    const visibleEntries = this.shouldLimitToRecent()
      ? filtered.filter((entry) => entry.date >= recentCutoff)
      : filtered;
    this.filteredEntries = visibleEntries;

    this.listEl.empty();

    if (visibleEntries.length === 0) {
      this.renderEmptyState();
      return;
    }

    let lastYear = null, lastMonth = null, lastDate = null;
    const total = visibleEntries.length;

    // 分批渲染，避免一次性阻塞主线程
    for (let i = 0; i < total; i += RENDER_BATCH) {
      if (token !== this._renderToken) return;

      const frag = document.createDocumentFragment();
      const tasks = [];
      const end = Math.min(i + RENDER_BATCH, total);

      for (let j = i; j < end; j++) {
        const e = visibleEntries[j];
        const year = e.date.slice(0, 4);
        if (year !== lastYear) {
          const h1 = document.createElement('h1');
          h1.className = 'journal-timeline-year-heading';
          h1.dataset.year = year;
          h1.textContent = year;
          frag.appendChild(h1);
          lastYear = year; lastMonth = null; lastDate = null;
        }
        if (e.month !== lastMonth) {
          const h2 = document.createElement('h2');
          h2.className = 'journal-timeline-month-heading';
          h2.dataset.month = e.month;
          h2.textContent = e.month;
          frag.appendChild(h2);
          lastMonth = e.month; lastDate = null;
        }
        if (e.date !== lastDate) {
          const h3 = document.createElement('h3');
          h3.className = 'journal-timeline-date-heading';
          h3.dataset.date = e.date;
          h3.textContent = e.date;
          frag.appendChild(h3);
          lastDate = e.date;
        }

        const cardEl = document.createElement('div');
        cardEl.className = 'journal-time-card';
        cardEl.dataset.sourcePath = e.sourcePath;
        cardEl.dataset.entryLine = String(e.line);
        if (!e.hasLink) cardEl.classList.add('is-unlinked');
        this.bindCardLongPress(cardEl, e);

        const timeEl = document.createElement('span');
        timeEl.className = 'journal-time-card-time';
        timeEl.textContent = e.time;
        this.bindTimeClick(timeEl, e);
        cardEl.appendChild(timeEl);

        const textEl = document.createElement('div');
        textEl.className = 'journal-time-card-text markdown-rendered';
        cardEl.appendChild(textEl);

        frag.appendChild(cardEl);
        tasks.push(this.renderMarkdown(e.text, textEl, e.sourcePath, e));
      }

      this.listEl.appendChild(frag);
      await Promise.all(tasks);

      if (end < total) {
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    if (token !== this._renderToken) return;

    const ms = typeof t0 === 'number' ? Math.round(performance.now() - t0) : 0;
    const rangeLabel = this.shouldLimitToRecent()
      ? `近${this.plugin.settings.timelineRecentDays}天`
      : '全部历史';
    if (this.statusEl) {
      this.statusEl.setText(`${rangeLabel} · ${visibleEntries.length} 条${ms ? ' · ' + ms + 'ms' : ''}`);
    }

    this.setupCollapsibleHeadings();
  }

  renderEmptyState() {
    if (!this.listEl || !this.filterEl) return;
    this.listEl.empty();
    if (this._dailyFolderMissing) {
      this.listEl.createEl('p', {
        text: '请在 Obsidian 设置 → 核心插件 → 日记 中设置日记文件夹。',
      });
    } else if (this.lastEntries.length === 0) {
      this.listEl.createEl('p', { text: '未找到 “- hh:mm:ss” 格式的时间块。' });
    } else if (this.shouldLimitToRecent()) {
      this.listEl.createEl('p', {
        text: `近${this.plugin.settings.timelineRecentDays}天内没有时间块；可在插件设置中调整默认显示范围。`,
      });
    } else {
      const filter = this.filterLabel(this.filterEl.value);
      const activeFilters = [
        filter !== '全部' ? filter : '',
        this.showIncompleteTasksOnly ? '含未完成复选框' : '',
      ].filter(Boolean);
      const filterSummary = activeFilters.length ? activeFilters.join('、') : '全部';
      this.listEl.createEl('p', {
        text: `当前筛选下无结果（共 ${this.lastEntries.length} 条时间块，筛选：${filterSummary}）。`,
      });
    }
    if (this.statusEl) this.statusEl.setText('');
  }

  /* ============================================================
   *  折叠标题
   * ============================================================ */
  setAllHeadingsCollapse(targetLevel) {
    if (!this.listEl) return;
    const children = Array.from(this.listEl.children);
    for (const el of children) {
      const l = { H1: 1, H2: 2, H3: 3 }[el.tagName];
      if (l) {
        let shouldCollapse = false;
        if (targetLevel === 'year' && l === 1) shouldCollapse = true;
        if (targetLevel === 'month' && l === 2) shouldCollapse = true;
        if (targetLevel === 'date' && l === 3) shouldCollapse = true;

        el.classList.toggle('is-collapsed', shouldCollapse);
        const arrow = el.querySelector('.journal-timeline-collapse-arrow');
        if (arrow) arrow.textContent = shouldCollapse ? '▸' : '▾';
      }
    }
    this.updateHeadingsVisibility();
  }

  setupCollapsibleHeadings() {
    if (!this.listEl) return;
    const levels = { H1: 1, H2: 2, H3: 3 };
    const children = Array.from(this.listEl.children);
    for (const el of children) {
      const level = levels[el.tagName];
      if (!level) continue;
      if (el.dataset.collapsibleBound) continue;
      el.dataset.collapsibleBound = '1';
      el.classList.add('journal-timeline-collapsible');
      const arrow = document.createElement('span');
      arrow.className = 'journal-timeline-collapse-arrow';
      arrow.textContent = el.classList.contains('is-collapsed') ? '▸' : '▾';
      el.prepend(arrow);

      el.addEventListener('click', () => this.toggleHeadingCollapse(el));
    }
    this.updateHeadingsVisibility();
  }

  toggleHeadingCollapse(headingEl) {
    const isCollapsed = headingEl.classList.toggle('is-collapsed');
    const arrow = headingEl.querySelector('.journal-timeline-collapse-arrow');
    if (arrow) arrow.textContent = isCollapsed ? '▸' : '▾';
    this.updateHeadingsVisibility();
  }

  // 根据各级标题的折叠状态，统一控制其后内容的显示与隐藏
  updateHeadingsVisibility() {
    if (!this.listEl) return;
    const LEVELS = { H1: 1, H2: 2, H3: 3 };
    let hiddenDepth = 0; // 0 表示当前无隐藏层级

    for (const el of this.listEl.children) {
      const level = LEVELS[el.tagName];

      if (level) {
        // 走到同级或更高级标题时，撤销上层隐藏
        if (hiddenDepth >= level) hiddenDepth = 0;

        if (hiddenDepth > 0) {
          el.style.display = 'none';
        } else {
          el.style.display = '';
          if (el.classList.contains('is-collapsed')) {
            hiddenDepth = level;
          }
        }
      } else {
        el.style.display = hiddenDepth > 0 ? 'none' : '';
      }
    }
  }

  /* ============================================================
   *  主页 / 导出
   * ============================================================ */
  async goHome() {
    try {
      const leaf = await this.plugin.activateView();
      const view = leaf && leaf.view;
      if (view instanceof TimelineView && view.renderer) {
        await view.renderer.resetToHome();
        return;
      }
    } catch (e) {
      console.error('[journal-flow] goHome failed', e);
    }
    await this.resetToHome();
  }

  async resetToHome() {
    if (this.filterEl) this.filterEl.value = '';
    this.showAllHistory = false;
    this.timeRangeFilter = null;
    this.showIncompleteTasksOnly = false;
    this.resetSearch();
    if (this.searchWrapEl) this.searchWrapEl.classList.add('is-hidden');
    this.cleanupTempArchivedOptions();
    if (this.lastEntries.length) {
      await this.renderView();
    } else {
      await this.render(true);
    }
    requestAnimationFrame(() => {
      if (this.listEl) this.listEl.scrollTop = 0;
      if (this.containerEl) this.containerEl.scrollTop = 0;
    });
  }

  renderMarkdown(md, el, sourcePath, entry) {
    let promise = Promise.resolve();
    if (MarkdownRenderer && typeof MarkdownRenderer.render === 'function') {
      promise = MarkdownRenderer.render(this.app, md, el, sourcePath, this.plugin).catch((e) => {
        el.textContent = md;
        console.error(e);
      });
    } else if (MarkdownRenderer && typeof MarkdownRenderer.renderMarkdown === 'function') {
      try {
        MarkdownRenderer.renderMarkdown(md, el, sourcePath, this.plugin);
      } catch (e) {
        el.textContent = md;
        console.error(e);
      }
    } else {
      el.textContent = md;
    }

    return promise.then(() => {
      this.bindInternalLinks(el, sourcePath);
      if (entry) this.bindTaskCheckboxes(el, entry);
    });
  }

  async exportTimeline() {
    const entries = this.filteredEntries || [];
    if (!entries.length) {
      new Notice('当前筛选下没有可导出的内容');
      return;
    }

    const filterValue = this.filterLabel(this.filterEl ? this.filterEl.value : '');
    const now = new Date();
    try {
      const vars = this.plugin.buildTemplateVars(entries, now, { filter: filterValue || '全部' });
      const userFolder = (this.plugin.settings.exportFolder || '').replace(/^\/+|\/+$/g, '');
      const folder = userFolder || this.plugin.getDailyNotesFolder() || '';
      let fileName = this.plugin.applyTemplate(
        this.plugin.settings.exportNameTemplate || '{{title}}-{{datetime}}',
        vars
      ).trim();
      fileName = fileName.replace(/[\\:*?"<>|]/g, '-');
      if (!fileName.endsWith('.md')) fileName += '.md';

      const base = fileName.replace(/\.md$/, '');
      let path = folder ? `${folder}/${base}.md` : `${base}.md`;
      let n = 1;
      while (this.app.vault.getAbstractFileByPath(path)) {
        path = folder ? `${folder}/${base}-${n}.md` : `${base}-${n}.md`;
        n++;
      }

      const md = this.plugin.buildExportMarkdown(entries, vars.title);
      const file = await this.app.vault.create(path, md);
      await this.app.workspace.getLeaf(true).openFile(file);
      new Notice('已导出：' + path);
    } catch (err) {
      console.error('[journal-flow] export failed', err);
      new Notice('导出失败：' + (err && err.message ? err.message : String(err)));
    }
  }
}

/* ============================================================
 *  TimelineView —— 侧边栏时间轴视图的封装
 * ============================================================ */
class TimelineView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.renderer = null;
  }

  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return '时间轴视图'; }
  getIcon() { return 'git-branch'; }

  async onOpen() {
    this.renderer = new TimelineRenderer(this.plugin, this.contentEl, { live: true });
    await this.renderer.mount();
  }

  async onClose() {
    if (this.renderer) {
      await this.renderer.unmount();
      this.renderer = null;
    }
  }

  async applyExternalFilter(filter) {
    if (this.renderer) await this.renderer.applyExternalFilter(filter);
  }
}

/* ============================================================
 *  日期时间范围筛选弹窗
 * ============================================================ */
class TimeRangeFilterModal extends Modal {
  constructor(app, currentRange, onApply) {
    super(app);
    this.currentRange = currentRange;
    this.onApply = onApply;
  }

  onOpen() {
    this.titleEl.setText('按年月日时分秒筛选');
    this.contentEl.createDiv({
      cls: 'journal-timeline-hint',
      text: '选择起止日期和时间，时间默认 00:00:00，筛选范围精确到秒。',
    });

    const fields = this.contentEl.createDiv({ cls: 'journal-time-range-fields' });
    const startField = fields.createDiv({ cls: 'journal-time-range-field' });
    startField.createSpan({ text: '开始' });
    const startInputs = startField.createDiv({ cls: 'journal-time-range-inputs' });
    const startDate = startInputs.createEl('input', { type: 'date' });
    startDate.value = this.currentRange ? this.currentRange.startDate : '';
    const startTime = startInputs.createEl('input', { type: 'time' });
    startTime.step = '1';
    startTime.value = this.currentRange ? this.currentRange.startTime : '00:00:00';

    const endField = fields.createDiv({ cls: 'journal-time-range-field' });
    endField.createSpan({ text: '结束' });
    const endInputs = endField.createDiv({ cls: 'journal-time-range-inputs' });
    const endDate = endInputs.createEl('input', { type: 'date' });
    endDate.value = this.currentRange ? this.currentRange.endDate : '';
    const endTime = endInputs.createEl('input', { type: 'time' });
    endTime.step = '1';
    endTime.value = this.currentRange ? this.currentRange.endTime : '00:00:00';

    const buttons = this.contentEl.createDiv({ cls: 'journal-timeline-buttons' });
    buttons.createEl('button', { text: '清除筛选' }).onclick = () => {
      this.onApply(null);
      this.close();
    };
    buttons.createEl('button', { text: '取消' }).onclick = () => this.close();
    buttons.createEl('button', { text: '应用', cls: 'mod-cta' }).onclick = () => {
      const startDateValue = startDate.value;
      const startTimeValue = normalizeTimeInput(startTime.value);
      const endDateValue = endDate.value;
      const endTimeValue = normalizeTimeInput(endTime.value);
      if (!startDateValue || !endDateValue) {
        new Notice('请选择开始和结束日期');
        return;
      }
      const startValue = dateTimeKey(startDateValue, startTimeValue);
      const endValue = dateTimeKey(endDateValue, endTimeValue);
      if (startValue > endValue) {
        new Notice('开始时间不能晚于结束时间');
        return;
      }
      this.onApply({
        startDate: startDateValue,
        startTime: startTimeValue,
        endDate: endDateValue,
        endTime: endTimeValue,
      });
      this.close();
    };
  }
}

/* ============================================================
 *  归档选择模态框
 * ============================================================ */
class ArchiveSelectModal extends Modal {
  constructor(app, plugin, onDone) {
    super(app);
    this.plugin = plugin;
    this.onDone = onDone;
    this._selected = new Set(plugin.settings.archivedFilters || []);
    this._targets = [];
    this._query = '';
  }

  onOpen() {
    const { contentEl, titleEl } = this;
    titleEl.setText('管理归档列表');

    contentEl.createDiv({
      cls: 'journal-timeline-hint',
      text: '勾选的目标将从视图下拉框中隐藏（归档）。取消勾选即恢复显示。归档只影响下拉框展示，导出、双链跳转、代码块 filter 等其他功能不受影响。',
    });

    this._targets = this.collectAllTargets();

    if (this._targets.length === 0) {
      contentEl.createEl('p', { text: '当前没有可归档的链接目标。请先打开时间轴并加载数据。' });
      const btns0 = contentEl.createDiv({ cls: 'journal-timeline-buttons' });
      btns0.createEl('button', { text: '关闭' }).onclick = () => this.close();
      return;
    }

    const searchWrap = contentEl.createDiv({ cls: 'journal-archive-search' });
    const searchInput = searchWrap.createEl('input', {
      type: 'text',
      placeholder: '搜索目标…',
    });
    searchInput.value = this._query;
    searchInput.oninput = () => {
      this._query = searchInput.value || '';
      this.renderList();
    };

    this.listEl = contentEl.createDiv({ cls: 'journal-archive-list' });

    const btns = contentEl.createDiv({ cls: 'journal-timeline-buttons' });
    const allBtn = btns.createEl('button', { text: '全选' });
    const noneBtn = btns.createEl('button', { text: '全不选' });
    const okBtn = btns.createEl('button', { text: '确定', cls: 'mod-cta' });
    const cancelBtn = btns.createEl('button', { text: '取消' });

    allBtn.onclick = () => {
      for (const t of this._targets) this._selected.add(t);
      this.renderList();
    };
    noneBtn.onclick = () => {
      this._selected.clear();
      this.renderList();
    };
    okBtn.onclick = async () => {
      await this.plugin.setArchivedFilters(Array.from(this._selected));
      new Notice('已更新归档列表');
      this.onDone && this.onDone();
      this.close();
    };
    cancelBtn.onclick = () => this.close();

    this.renderList();
  }

  // 复用 plugin 级别的聚合，避免与「插入筛选链接」模态框重复扫描
  collectAllTargets() {
    const arr = this.plugin.collectAllTargetsFromViews();
    arr.push(UNLINKED_FILTER);
    return arr;
  }

  renderList() {
    if (!this.listEl) return;
    this.listEl.empty();

    const q = (this._query || '').toLowerCase();
    const visible = this._targets.filter((t) => {
      if (!q) return true;
      const label = (t === UNLINKED_FILTER ? '无链接' : t).toLowerCase();
      return label.includes(q);
    });

    if (visible.length === 0) {
      this.listEl.createDiv({ cls: 'journal-archive-empty', text: '无匹配项' });
      return;
    }

    const frag = document.createDocumentFragment();
    for (const t of visible) {
      const row = document.createElement('div');
      row.className = 'journal-archive-row';

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = this._selected.has(t);
      cb.dataset.target = t;
      cb.onchange = () => {
        if (cb.checked) this._selected.add(t);
        else this._selected.delete(t);
      };

      const label = document.createElement('label');
      label.textContent = t === UNLINKED_FILTER ? '无链接' : t;
      label.onclick = (e) => {
        e.preventDefault();
        cb.checked = !cb.checked;
        cb.onchange();
      };

      row.appendChild(cb);
      row.appendChild(label);
      frag.appendChild(row);
    }
    this.listEl.appendChild(frag);
  }

  onClose() { this.contentEl.empty(); }
}

/* ============================================================
 *  插入筛选链接弹窗
 * ============================================================ */
class InsertFilterLinkModal extends Modal {
  constructor(app, plugin, onSubmit) {
    super(app);
    this.plugin = plugin;
    this.onSubmit = onSubmit;
    this._filter = '';
    this._query = '';
  }

  onOpen() {
    const { contentEl, titleEl } = this;
    titleEl.setText('插入筛选链接');

    contentEl.createDiv({
      cls: 'journal-timeline-hint',
      text: '搜索并选择链接目标，插入的自定义链接会打开时间轴并切换到该筛选。普通文件链接使用 Obsidian 原生 obsidian://open 链接。',
    });

    const targets = this.collectTargets();
    this._targets = ['', UNLINKED_FILTER, ...targets];

    const searchWrap = contentEl.createDiv({ cls: 'journal-filter-search' });
    this.searchInputEl = searchWrap.createEl('input', {
      type: 'text',
      placeholder: '搜索链接目标',
    });
    this.searchResultsEl = searchWrap.createDiv({ cls: 'journal-filter-search-results' });
    this.searchInputEl.oninput = () => {
      this._query = this.searchInputEl.value || '';
      this.renderSearchResults();
    };
    this.searchInputEl.onkeydown = (evt) => {
      if (evt.key === 'Enter') {
        const first = this.searchResultsEl.querySelector('.journal-filter-search-item');
        if (first) first.click();
      }
    };

    const btns = contentEl.createDiv({ cls: 'journal-timeline-buttons' });
    btns.createEl('button', { text: '插入', cls: 'mod-cta' }).onclick = () => this.doInsert();
    btns.createEl('button', { text: '取消' }).onclick = () => this.close();

    this.renderSearchResults();
    setTimeout(() => this.searchInputEl?.focus(), 0);
  }

  collectTargets() {
    return this.plugin.collectAllTargetsFromViews();
  }

  renderSearchResults() {
    if (!this.searchResultsEl) return;
    this.searchResultsEl.empty();

    const query = (this._query || '').trim().toLowerCase();
    const visible = this._targets.filter((target) => {
      const label = target === '' ? '全部' : target === UNLINKED_FILTER ? '无链接' : target;
      return !query || label.toLowerCase().includes(query);
    });

    if (!visible.length) {
      this.searchResultsEl.createDiv({
        cls: 'journal-filter-search-empty',
        text: '没有匹配的链接目标',
      });
      return;
    }

    const frag = document.createDocumentFragment();
    for (const target of visible) {
      const label = target === '' ? '全部' : target === UNLINKED_FILTER ? '无链接' : target;
      const item = document.createElement('div');
      item.className = 'journal-filter-search-item';
      if (target === this._filter) item.classList.add('is-active');
      item.textContent = label;
      item.onclick = () => {
        this._filter = target;
        this.renderSearchResults();
      };
      frag.appendChild(item);
    }
    this.searchResultsEl.appendChild(frag);
  }

  buildLink() {
    const f = this._filter || '';
    let text;
    if (!f) text = '全部';
    else if (f === UNLINKED_FILTER) text = '无链接';
    else text = f;

    const query = f ? `?filter=${encodeURIComponent(f)}` : '';
    const url = escapeMarkdownLinkUrl(`obsidian://${PROTOCOL_ACTION}${query}`);
    return `[${escapeMarkdownLinkText(text)}](${url})`;
  }

  doInsert() {
    const md = this.buildLink();
    try {
      this.onSubmit(md);
      new Notice('已插入链接');
    } catch (err) {
      console.error(err);
      new Notice('插入失败：' + (err && err.message ? err.message : String(err)));
    }
    this.close();
  }

  onClose() { this.contentEl.empty(); }
}

/* ============================================================
 *  设置面板
 * ============================================================ */
class JournalFlowSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  // 统一委托 plugin.refreshArchiveUI 遍历所有 renderer
  refreshAllViews() {
    this.plugin.refreshArchiveUI();
  }

  renderChipList(containerEl, items, onRemove, emptyHint, onItemsChanged) {
    if (!items.length) {
      if (emptyHint) {
        containerEl.createEl('p', {
          cls: 'setting-item-description',
          text: emptyHint,
        });
      }
      return;
    }

    const wrap = containerEl.createDiv({ cls: 'journal-settings-chips' });
    for (const target of items) {
      const label = target === UNLINKED_FILTER ? '无链接' : target;
      const chip = wrap.createDiv({ cls: 'journal-settings-chip' });
      chip.createSpan({ cls: 'journal-settings-chip-label', text: label });
      const xBtn = chip.createEl('button', { cls: 'journal-settings-chip-x', text: '×' });
      xBtn.setAttribute('aria-label', '移除');
      xBtn.title = '移除';
      xBtn.onclick = async (e) => {
        e.preventDefault();
        e.stopPropagation();
        await onRemove(target);
        this.refreshAllViews();
        const nextButton = chip.nextElementSibling
          ? chip.nextElementSibling.querySelector('button')
          : null;
        const previousButton = chip.previousElementSibling
          ? chip.previousElementSibling.querySelector('button')
          : null;
        chip.remove();
        if (!items.length) {
          if (emptyHint) {
            const empty = document.createElement('p');
            empty.className = 'setting-item-description';
            empty.textContent = emptyHint;
            wrap.replaceWith(empty);
          } else {
            wrap.remove();
          }
        }
        if (onItemsChanged) onItemsChanged(items.length);
        const focusTarget = nextButton || previousButton;
        if (focusTarget && focusTarget.isConnected) {
          focusTarget.focus({ preventScroll: true });
        }
      };
    }
  }

  display() {
    const { containerEl } = this;
    const scrollPositions = [];
    for (let el = containerEl; el; el = el.parentElement) {
      if (el.scrollTop > 0) scrollPositions.push([el, el.scrollTop]);
    }
    const windowScrollY = window.scrollY;
    containerEl.empty();

    /* ============================================================
     *  一、时间轴 · 基础
     * ============================================================ */
    containerEl.createEl('h3', { text: '时间轴 · 基础' });

    new Setting(containerEl)
      .setName('日记回车自动缩进')
      .setDesc('开启后，仅在“日记”核心插件配置的文件夹范围内按 Enter 时，普通行缩进四个空格；复选框和列表行会继承列表格式（有序编号递增，复选框新行置为未完成）。粘贴多行文本时，首行保持原样，其余每行行首加四个空格。未设置核心插件文件夹时，此功能不生效。')
      .addToggle((toggle) => toggle
        .setValue(!!this.plugin.settings.autoIndentJournalLines)
        .onChange(async (value) => {
          this.plugin.settings.autoIndentJournalLines = value;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('开机时自动打开时间轴')
      .setDesc('开启后，Obsidian 启动完毕时自动打开时间轴视图。')
      .addToggle((t) => t
        .setValue(!!this.plugin.settings.autoOpenOnStartup)
        .onChange(async (v) => {
          this.plugin.settings.autoOpenOnStartup = v;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('时间轴默认显示范围')
      .setDesc('主页默认只显示所选天数内的记录；搜索、目标筛选和日期范围筛选仍会查询全部历史。选择“全部历史”可始终显示所有记录。')
      .addDropdown((d) => {
        for (const days of TIMELINE_HISTORY_DAYS_OPTIONS) {
          d.addOption(String(days), `最近 ${days} 天`);
        }
        d.addOption('0', '全部历史');
        d.setValue(String(this.plugin.settings.timelineRecentDays));
        d.onChange(async (value) => {
          this.plugin.settings.timelineRecentDays = Number(value);
          await this.plugin.saveSettings();
          this.refreshAllViews();
        });
      });

    new Setting(containerEl)
      .setName('移动端在侧边栏打开时间轴')
      .setDesc('开启后，移动端打开时间轴时会显示在左侧边栏；关闭时仍以主工作区标签页打开。')
      .addToggle((t) => t
        .setValue(!!this.plugin.settings.mobileTimelineInSidebar)
        .onChange(async (v) => {
          this.plugin.settings.mobileTimelineInSidebar = v;
          await this.plugin.saveSettings();
          for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
            leaf.detach();
          }
        }));

    new Setting(containerEl)
      .setName('限制代码块高度')
      .setDesc('开启后，代码块限高 60vh 并在内部滚动；关闭后，代码块随页面自然滚动。')
      .addToggle((t) => t
        .setValue(!!this.plugin.settings.limitCodeBlockHeight)
        .onChange(async (v) => {
          this.plugin.settings.limitCodeBlockHeight = v;
          await this.plugin.saveSettings();
          this.plugin.refreshLayout();
        }));

    new Setting(containerEl)
      .setName('筛选抽屉默认状态')
      .setDesc('控制时间轴视图中「筛选抽屉」的初始状态。展开：完整显示工具栏；迷你：只显示一个小圆角正方形图标（点击可展开）。注意：此设置仅影响新打开视图时的初始状态，不影响运行中用户手动切换的状态。')
      .addDropdown((d) => d
        .addOption('full', '展开（完整工具栏）')
        .addOption('mini', '迷你（小圆角图标）')
        .setValue(this.plugin.settings.drawerDefaultState || 'full')
        .onChange(async (v) => {
          this.plugin.settings.drawerDefaultState = ['full', 'mini'].includes(v) ? v : 'full';
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('日期标题紧凑横向排列')
      .setDesc('开启后，日期（如 2026-11-14）将横向排布（原版效果）；关闭后，日期将独占一行（优化后效果，更利于阅读和点击）。')
      .addToggle((t) =>
        t.setValue(!!this.plugin.settings.compactDateHeading).onChange(async (v) => {
          this.plugin.settings.compactDateHeading = v;
          await this.plugin.saveSettings();
          this.refreshAllViews();
        })
      );

    new Setting(containerEl)
      .setName('显示卡片外边框')
      .setDesc('开启后，每个时间块外侧显示加粗边框和微阴影；关闭则完全平铺，仅靠背景色区分。')
      .addToggle((t) =>
        t.setValue(!!this.plugin.settings.timeCardBorder).onChange(async (v) => {
          this.plugin.settings.timeCardBorder = v;
          await this.plugin.saveSettings();
          this.refreshAllViews();
        })
      );

    /* ============================================================
     *  三、时间轴 · 置顶
     * ============================================================ */
    containerEl.createEl('h3', { text: '时间轴 · 置顶' });

    const pinned = this.plugin.settings.pinnedFilters || [];
    if (!pinned.length) {
      containerEl.createEl('p', {
        cls: 'setting-item-description',
        text: '（无）在视图工具栏选择筛选目标后，通过「⋯ 更多」菜单置顶。筛选抽屉内会显示快捷 chip，单击即可切换筛选。',
      });
    } else {
      const header = new Setting(containerEl)
        .setName(`已置顶 ${pinned.length} 个目标`)
        .setDesc('点击 × 取消置顶。');
      header.addButton((b) => b
        .setButtonText('清除全部')
        .setWarning()
        .onClick(async () => {
          if (!window.confirm('确定要清除所有置顶吗？')) return;
          await this.plugin.clearPinnedFilters();
          this.refreshAllViews();
          this.display();
        }));
      const pinnedDetails = containerEl.createEl('details', {
        cls: 'journal-settings-pinned-details',
      });
      const pinnedSummary = pinnedDetails.createEl('summary', {
        text: `查看已置顶目标（${pinned.length}）`,
      });
      this.renderChipList(pinnedDetails, pinned, async (target) => {
        await this.plugin.togglePinnedFilter(target);
      }, undefined, (count) => {
        if (count > 0) {
          header.setName(`已置顶 ${count} 个目标`);
          pinnedSummary.setText(`查看已置顶目标（${count}）`);
        } else {
          pinnedDetails.remove();
          header.settingEl.remove();
        }
      });
    }

    /* ============================================================
     *  四、时间轴 · 归档
     * ============================================================ */
    containerEl.createEl('h3', { text: '时间轴 · 归档' });

    new Setting(containerEl)
      .setName('启用归档功能')
      .setDesc('开启后，视图工具栏“⋯ 更多”菜单中会出现“归档当前筛选”。归档的目标将从筛选下拉框中隐藏，但导出、双链跳转、代码块 filter、协议链接等完全不受影响。关闭此开关则所有归档项恢复显示（归档数据保留）。')
      .addToggle((t) => t
        .setValue(!!this.plugin.settings.archiveEnabled)
        .onChange(async (v) => {
          await this.plugin.setArchiveEnabled(v);
          this.refreshAllViews();
          this.display();
        }));

    if (this.plugin.settings.archiveEnabled) {
      const archived = this.plugin.settings.archivedFilters || [];

      const archiveSetting = new Setting(containerEl)
        .setName('管理归档')
        .setDesc(archived.length
          ? `已归档 ${archived.length} 个目标（不会出现在视图下拉框中）。展开下方列表可点击 × 取消归档。`
          : '（无）尚未归档任何目标。也可以在“⋯ 更多”菜单中归档当前筛选。');
      archiveSetting.addButton((b) => b
        .setButtonText('打开管理列表…')
        .setCta()
        .onClick(() => {
          new ArchiveSelectModal(this.app, this.plugin, () => {
            this.refreshAllViews();
            this.display();
          }).open();
        }));
      if (archived.length) {
        archiveSetting.addButton((b) => b
          .setButtonText('清除全部')
          .setWarning()
          .onClick(async () => {
            if (!window.confirm('确定要清除所有归档吗？所有目标将重新出现在下拉框中。')) return;
            await this.plugin.clearArchivedFilters();
            this.refreshAllViews();
            this.display();
          }));
        const archiveDetails = containerEl.createEl('details', {
          cls: 'journal-settings-archive-details',
        });
        const archiveSummary = archiveDetails.createEl('summary', {
          text: `查看已归档目标（${archived.length}）`,
        });
        this.renderChipList(archiveDetails, archived, async (target) => {
          await this.plugin.toggleArchivedFilter(target);
        }, undefined, (count) => {
          if (count) {
            archiveSummary.setText(`查看已归档目标（${count}）`);
            archiveSetting.setDesc(
              `已归档 ${count} 个目标（不会出现在视图下拉框中）。展开下方列表可点击 × 取消归档。`
            );
          } else {
            archiveDetails.remove();
            archiveSetting.setDesc('（无）尚未归档任何目标。也可以在“⋯ 更多”菜单中归档当前筛选。');
          }
        });
      }
    }

    /* ============================================================
     *  五、时间轴 · 导出
     * ============================================================ */
    containerEl.createEl('h3', { text: '时间轴 · 导出' });

    new Setting(containerEl)
      .setName('导出文件夹')
      .setDesc('导出时间轴文件的保存目录。留空则使用“日记”核心插件配置的文件夹。')
      .addText((t) => t
        .setPlaceholder('日记/导出')
        .setValue(this.plugin.settings.exportFolder || '')
        .onChange(async (v) => {
          this.plugin.settings.exportFolder = v.trim();
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('文件名模板')
      .setDesc('支持：{{title}} {{date}} {{time}} {{datetime}} {{year}} {{month}} {{day}} {{count}} {{folder}} {{filter}}')
      .addText((t) => t
        .setPlaceholder('{{title}}-{{datetime}}')
        .setValue(this.plugin.settings.exportNameTemplate || '')
        .onChange(async (v) => {
          this.plugin.settings.exportNameTemplate = v.trim();
          await this.plugin.saveSettings();
        }));

    requestAnimationFrame(() => {
      for (let i = scrollPositions.length - 1; i >= 0; i--) {
        const [el, scrollTop] = scrollPositions[i];
        if (el.isConnected) el.scrollTop = scrollTop;
      }
      if (window.scrollY !== windowScrollY) window.scrollTo(window.scrollX, windowScrollY);
    });
  }
}

module.exports = JournalFlowPlugin; 