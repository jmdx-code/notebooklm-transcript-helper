import { MAX_ROWS, newRow, parseTsv, providerForUrl, serializeTsv, rowIssue, type RecordRow } from "@/lib/recordWorkspace";
import { WorkspaceClient } from "./workspaceClient";

const HEIGHT = 72;
const BASE_COLUMNS = [
  { key: "displayId", label: "ID（可留空）" },
  { key: "url", label: "视频链接 · Drive / Facebook / IG / TikTok" },
  { key: "transcript", label: "原文转录" },
  { key: "translation", label: "译文结果" }
] as const;

const FRAME_COLUMNS = [
  { key: "frameUrl", label: "拼图链接" },
  { key: "framePreview", label: "拼图预览" }
] as const;

const DEFAULT_BASE_WIDTHS = [145, 280, 260, 260];
const DEFAULT_FRAME_WIDTHS = [210, 140];

type Cell = { row: number; col: number };

function isSafeHttpsUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === "https:" && !u.username && !u.password;
  } catch {
    return false;
  }
}

export class RecordGrid {
  readonly selected = new Set<string>();
  private anchor: Cell = { row: 0, col: 0 };
  private focus: Cell = { row: 0, col: 0 };
  private dragging = false;
  private editor?: HTMLInputElement;
  private viewport: HTMLElement;
  private body: HTMLElement;
  private head: HTMLElement;
  private widths: number[];
  private showFrames: boolean;
  private disposed = false;
  private rowOrder: string[] = [];
  private observer: ResizeObserver;

  constructor(
    readonly host: HTMLElement,
    readonly store: WorkspaceClient,
    readonly busy: () => boolean,
    readonly report: (text: string) => void,
    initialShowFrames = false
  ) {
    this.showFrames = Boolean(initialShowFrames);
    this.widths = [...store.state.widths];
    host.classList.add("nr-grid");
    host.setAttribute("role", "grid");
    host.setAttribute("aria-label", "视频转录记录表");
    host.tabIndex = 0;
    host.innerHTML = '<div class="nr-grid-scroll"><div class="nr-grid-head" role="row"></div><div class="nr-grid-body"></div></div>';
    this.viewport = host.querySelector(".nr-grid-scroll")!;
    this.head = host.querySelector(".nr-grid-head")!;
    this.body = host.querySelector(".nr-grid-body")!;
    this.renderHead();
    this.viewport.addEventListener("scroll", () => this.renderRows());
    host.addEventListener("pointerdown", (event) => this.pointer(event));
    host.addEventListener("pointerover", (event) => {
      if (!this.dragging) return;
      const cell = (event.target as Element).closest<HTMLElement>("[data-cell]");
      if (cell) {
        this.focus = { row: Number(cell.dataset.row), col: Number(cell.dataset.col) };
        this.highlight();
      }
    });
    document.addEventListener("pointerup", this.endDrag);
    host.addEventListener("dblclick", (event) => {
      const cell = (event.target as Element).closest<HTMLElement>("[data-cell]");
      if (!cell) return;
      this.focus = { row: Number(cell.dataset.row), col: Number(cell.dataset.col) };
      this.openCell();
    });
    host.addEventListener("keydown", (event) => this.key(event));
    host.addEventListener("copy", (event) => {
      if (this.editor || (event.target as Element).closest("dialog")) return;
      event.preventDefault();
      event.clipboardData?.setData("text/plain", this.copyText());
    });
    host.addEventListener("paste", (event) => {
      if ((event.target as Element).closest("dialog")) return;
      const text = event.clipboardData?.getData("text/plain");
      if (text === undefined) return;
      if (this.editor && !/[\t\n]/.test(text)) return;
      event.preventDefault();
      if (this.editor) this.editor.dataset.cancelled = "true";
      this.editor?.blur();
      this.editor = undefined;
      void this.paste(text).catch((e) => this.report(e.message));
    });
    this.observer = new ResizeObserver(() => this.renderRows());
    this.observer.observe(this.viewport);
    this.render();
  }

  private endDrag = () => {
    this.dragging = false;
  };

  private columns() {
    return this.showFrames ? [...BASE_COLUMNS, ...FRAME_COLUMNS] : [...BASE_COLUMNS];
  }

  private colCount(): number {
    return this.showFrames ? 6 : 4;
  }

  private activeWidths(): number[] {
    const base = [0, 1, 2, 3].map((i) => this.widths[i] || DEFAULT_BASE_WIDTHS[i]);
    if (!this.showFrames) return base;
    return [...base, this.widths[4] || DEFAULT_FRAME_WIDTHS[0], this.widths[5] || DEFAULT_FRAME_WIDTHS[1]];
  }

  private template(): string {
    return `32px ${this.activeWidths().map((w) => `${w}px`).join(" ")}`;
  }

  private renderHead(): void {
    const cols = this.columns();
    this.head.innerHTML =
      '<label><input type="checkbox" aria-label="全选记录"></label>' +
      cols
        .map(
          (col, i) =>
            `<div role="columnheader">${col.label}<span class="nr-resize" data-resize="${i}" title="拖动调整列宽"></span></div>`
        )
        .join("");
    this.head.querySelector("input")!.addEventListener("change", (event) => {
      this.selected.clear();
      if ((event.target as HTMLInputElement).checked) {
        this.store.state.rows.forEach((r) => this.selected.add(r.rowId));
      }
      this.render();
    });
  }

  setShowFrames(enabled: boolean): void {
    const next = Boolean(enabled);
    if (this.showFrames === next) return;
    this.showFrames = next;
    const maxCol = this.colCount() - 1;
    this.anchor.col = Math.min(this.anchor.col, maxCol);
    this.focus.col = Math.min(this.focus.col, maxCol);
    this.renderHead();
    this.render();
  }

  render() {
    if (this.disposed) return;
    const nextOrder = this.store.state.rows.map((r) => r.rowId);
    if (this.rowOrder.length && this.rowOrder.some((id, i) => id !== nextOrder[i])) {
      for (const cell of [this.anchor, this.focus]) {
        const id = this.rowOrder[cell.row],
          index = id ? nextOrder.indexOf(id) : -1;
        cell.row = index >= 0 ? index : Math.min(cell.row, nextOrder.length);
      }
    }
    this.rowOrder = nextOrder;
    for (const id of this.selected) {
      if (!this.store.state.rows.some((r) => r.rowId === id)) this.selected.delete(id);
    }
    if (!this.editor) {
      const stored = this.store.state.widths;
      if (stored.length >= 6) {
        this.widths = [...stored];
      } else {
        this.widths = [
          stored[0] || DEFAULT_BASE_WIDTHS[0],
          stored[1] || DEFAULT_BASE_WIDTHS[1],
          stored[2] || DEFAULT_BASE_WIDTHS[2],
          stored[3] || DEFAULT_BASE_WIDTHS[3],
          this.widths[4] || DEFAULT_FRAME_WIDTHS[0],
          this.widths[5] || DEFAULT_FRAME_WIDTHS[1]
        ];
      }
    }
    this.head.style.gridTemplateColumns = this.template();
    const checkbox = this.head.querySelector<HTMLInputElement>("input")!;
    checkbox.checked = this.store.state.rows.length > 0 && this.selected.size === this.store.state.rows.length;
    checkbox.indeterminate = this.selected.size > 0 && !checkbox.checked;
    this.host.setAttribute("aria-rowcount", String(this.store.state.rows.length + 1));
    this.host.setAttribute("aria-colcount", String(this.colCount() + 1));
    this.renderRows();
  }

  private renderRows() {
    if (this.editor || this.disposed) return;
    const rows = this.store.state.rows,
      count = Math.min(MAX_ROWS, rows.length + 1);
    const start = Math.max(0, Math.floor((this.viewport.scrollTop - 34) / HEIGHT) - 3);
    const end = Math.min(count, start + Math.ceil((this.viewport.clientHeight || 360) / HEIGHT) + 7);
    const colCount = this.colCount();
    const widths = this.activeWidths();
    this.body.style.height = `${count * HEIGHT}px`;
    this.body.style.width = `${32 + widths.reduce((a, b) => a + b, 0)}px`;
    this.body.replaceChildren();
    for (let index = start; index < end; index++) {
      const row = rows[index],
        element = document.createElement("div");
      element.className = "nr-row";
      element.setAttribute("role", "row");
      element.style.top = `${index * HEIGHT}px`;
      element.style.gridTemplateColumns = this.template();
      const label = document.createElement("label"),
        check = document.createElement("input");
      check.type = "checkbox";
      check.disabled = !row;
      check.checked = Boolean(row && this.selected.has(row.rowId));
      check.setAttribute("aria-label", `选择第 ${index + 1} 行`);
      check.addEventListener("change", () => {
        if (!row) return;
        check.checked ? this.selected.add(row.rowId) : this.selected.delete(row.rowId);
        this.render();
      });
      label.append(check);
      element.append(label);

      for (let col = 0; col < colCount; col++) {
        const cell = document.createElement("div");
        cell.className = "nr-cell";
        cell.dataset.cell = "";
        cell.dataset.row = String(index);
        cell.dataset.col = String(col);
        cell.setAttribute("role", "gridcell");

        if (col === 5) {
          // 拼图预览列
          cell.classList.add("nr-preview-cell");
          if (row?.frameUrl && isSafeHttpsUrl(row.frameUrl)) {
            const img = document.createElement("img");
            img.className = "nr-thumb";
            img.src = row.frameUrl;
            img.alt = "拼图预览";
            img.loading = "lazy";
            img.referrerPolicy = "no-referrer";
            cell.title = "双击查看完整拼图";
            cell.append(img);
          } else if (row?.framePhase === "working") {
            const status = document.createElement("small");
            status.textContent = "生成拼图中…";
            status.className = "nr-working";
            cell.append(status);
          } else if (row?.frameError) {
            const text = document.createElement("span");
            text.className = "nr-cell-text nr-placeholder";
            text.textContent = "抽帧失败";
            cell.append(text);
            cell.classList.add("nr-note");
            cell.title = row.frameError;
            cell.dataset.note = row.frameError;
          } else {
            const text = document.createElement("span");
            text.className = "nr-cell-text nr-placeholder";
            text.textContent = "";
            cell.append(text);
          }
          element.append(cell);
          continue;
        }

        const value =
          col === 0
            ? row?.displayId
            : col === 1
              ? row?.url
              : col === 2
                ? row?.transcript
                : col === 3
                  ? row?.translation
                  : row?.frameUrl;

        const text = document.createElement("span");
        text.className = "nr-cell-text";
        text.textContent =
          value || (col === 0 ? "ID（可留空）" : col === 1 ? "粘贴 Drive / Facebook / IG / TikTok 链接" : "");
        if (!value) text.classList.add("nr-placeholder");
        cell.append(text);

        if (row) {
          const note =
            col === 1
              ? rowIssue(row) || row.note
              : col === 2
                ? row.error
                : col === 3
                  ? row.translationError
                  : col === 4
                    ? row.frameError
                    : row.registrationError;
          if (note) {
            cell.classList.add("nr-note");
            cell.title = note;
            cell.dataset.note = note;
          } else if (col === 4 && row.frameUrl) {
            cell.title = `${row.frameUrl}（双击预览大图）`;
          }
          if (col < 2 && row.locked) cell.classList.add("nr-locked");
          if (
            (col === 2 && row.phase === "working") ||
            (col === 3 && row.translationPhase === "working") ||
            (col === 4 && row.framePhase === "working")
          ) {
            const status = document.createElement("small");
            status.textContent =
              col === 2 ? row.note || "处理中…" : col === 3 ? "翻译中…" : "抽帧中…";
            status.className = "nr-working";
            cell.append(status);
          }
          if (col === 0 && row.registeredKey) {
            const badge = document.createElement("small");
            badge.textContent = "已登记";
            badge.className = "nr-receipt";
            cell.append(badge);
          }
        }
        element.append(cell);
      }
      this.body.append(element);
    }
    this.highlight();
  }

  private pointer(event: PointerEvent) {
    const handle = (event.target as Element).closest<HTMLElement>("[data-resize]");
    if (handle) {
      event.preventDefault();
      const col = Number(handle.dataset.resize),
        x = event.clientX;
      const currentWidths = this.activeWidths();
      const width = currentWidths[col] || 160;
      handle.setPointerCapture(event.pointerId);
      const move = (e: PointerEvent) => {
        const nextW = Math.max(90, Math.min(1200, width + e.clientX - x));
        while (this.widths.length < currentWidths.length) {
          this.widths.push(currentWidths[this.widths.length] || 160);
        }
        this.widths[col] = nextW;
        this.head.style.gridTemplateColumns = this.template();
        this.renderRows();
      };
      const end = () => {
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", end);
        handle.removeEventListener("pointercancel", end);
        void this.store.command({ type: "widths", widths: this.activeWidths() }).catch((e) => this.report(e.message));
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", end);
      handle.addEventListener("pointercancel", end);
      return;
    }
    if ((event.target as Element).closest("input")) return;
    const cell = (event.target as Element).closest<HTMLElement>("[data-cell]");
    if (!cell) return;
    event.preventDefault();
    this.host.focus({ preventScroll: true });
    this.focus = { row: Number(cell.dataset.row), col: Number(cell.dataset.col) };
    if (!event.shiftKey) this.anchor = { ...this.focus };
    this.dragging = true;
    this.highlight();
  }

  private bounds() {
    return {
      r0: Math.min(this.anchor.row, this.focus.row),
      r1: Math.max(this.anchor.row, this.focus.row),
      c0: Math.min(this.anchor.col, this.focus.col),
      c1: Math.max(this.anchor.col, this.focus.col)
    };
  }

  private highlight() {
    const b = this.bounds();
    this.body.querySelectorAll<HTMLElement>("[data-cell]").forEach((cell) => {
      const row = Number(cell.dataset.row),
        col = Number(cell.dataset.col);
      cell.classList.toggle("nr-selected", row >= b.r0 && row <= b.r1 && col >= b.c0 && col <= b.c1);
    });
  }

  private cellValue(row: RecordRow, col: number): string {
    if (col === 0) return String(row.displayId || "");
    if (col === 1) return String(row.url || "");
    if (col === 2) return String(row.transcript || "");
    if (col === 3) return String(row.translation || "");
    return String(row.frameUrl || "");
  }

  copyText() {
    const b = this.bounds();
    return serializeTsv(
      this.store.state.rows.slice(b.r0, b.r1 + 1).map((r) => {
        const out: string[] = [];
        for (let c = b.c0; c <= b.c1; c++) out.push(this.cellValue(r, c));
        return out;
      })
    );
  }

  private key(event: KeyboardEvent) {
    if (this.editor || (event.target as Element).closest("dialog,input")) return;
    const maxCol = this.colCount() - 1;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
      event.preventDefault();
      this.anchor = { row: 0, col: 0 };
      this.focus = { row: Math.max(0, this.store.state.rows.length - 1), col: maxCol };
      this.highlight();
      return;
    }
    const moves: Record<string, [number, number]> = {
      ArrowDown: [1, 0],
      ArrowUp: [-1, 0],
      ArrowLeft: [0, -1],
      ArrowRight: [0, 1],
      Tab: [0, event.shiftKey ? -1 : 1]
    };
    if (moves[event.key]) {
      event.preventDefault();
      const [r, c] = moves[event.key];
      this.focus = {
        row: Math.min(this.store.state.rows.length, Math.max(0, this.focus.row + r)),
        col: Math.max(0, Math.min(maxCol, this.focus.col + c))
      };
      if (!event.shiftKey || event.key === "Tab") this.anchor = { ...this.focus };
      const top = this.focus.row * HEIGHT;
      if (top < this.viewport.scrollTop) this.viewport.scrollTop = top;
      if (top + HEIGHT > this.viewport.scrollTop + this.viewport.clientHeight - 34) {
        this.viewport.scrollTop = top + HEIGHT - this.viewport.clientHeight + 34;
      }
      this.renderRows();
      return;
    }
    if (event.key === "Enter" || event.key === "F2") {
      event.preventDefault();
      this.openCell();
    } else if (event.key === "Delete" || event.key === "Backspace") {
      if (this.busy()) {
        event.preventDefault();
        this.report("请先暂停，再编辑记录。");
        return;
      }
      event.preventDefault();
      const b = this.bounds();
      const cells: { rowId: string; field: "displayId" | "url"; value: string }[] = [];
      for (const row of this.store.state.rows.slice(b.r0, b.r1 + 1)) {
        for (let col = b.c0; col <= Math.min(b.c1, 1); col++) {
          cells.push({ rowId: row.rowId, field: col === 0 ? "displayId" : "url", value: "" });
        }
      }
      if (cells.length) void this.store.command({ type: "edit", cells }).catch((e) => this.report(e.message));
    } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      this.openCell(event.key);
    }
  }

  private openCell(initial?: string) {
    const { row: index, col } = this.focus,
      row = this.store.state.rows[index];
    if (col === 4 || col === 5) {
      if (row?.frameUrl) {
        this.previewImage(row.frameUrl, row.displayId || "视频抽帧拼图");
      } else {
        this.preview(row?.frameError || "", row?.frameError ? "抽帧失败原因" : "尚未生成视频抽帧拼图");
      }
      return;
    }
    if (col > 1) {
      this.preview(
        col === 2 ? row?.transcript || "" : row?.translation || "",
        row ? (col === 2 ? row.error : row.translationError) : ""
      );
      return;
    }
    if (this.busy()) {
      this.report("请先暂停，再编辑记录。");
      return;
    }
    if (row?.locked) {
      this.report("该行已开始处理，ID 和链接已锁定。");
      return;
    }
    const cell = this.body.querySelector<HTMLElement>(`[data-row="${index}"][data-col="${col}"]`);
    if (!cell || this.editor) return;
    const input = document.createElement("input");
    this.editor = input;
    input.value = initial ?? String(col === 0 ? row?.displayId || "" : row?.url || "");
    input.className = "nr-editor";
    cell.append(input);
    input.focus();
    if (initial === undefined) input.select();
    let cancelled = false;
    input.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Escape") {
        cancelled = true;
        input.blur();
      } else if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        input.blur();
        this.host.focus();
      }
    });
    input.addEventListener(
      "blur",
      () => {
        this.editor = undefined;
        input.remove();
        if (cancelled || input.dataset.cancelled) {
          this.render();
          return;
        }
        if (!row && !input.value.trim()) {
          this.render();
          return;
        }
        const field = col === 0 ? "displayId" : "url";
        const work = row
          ? this.store.command({ type: "edit", cells: [{ rowId: row.rowId, field, value: input.value }] })
          : this.store.command({ type: "add", rows: [newRow(col === 0 ? input.value : "", col === 1 ? input.value : "")] });
        void work.catch((e) => {
          this.report(e.message);
          this.render();
        });
      },
      { once: true }
    );
  }

  private async paste(text: string) {
    if (this.busy()) throw new Error("请先暂停，再粘贴记录。");
    const parsed = parseTsv(text);
    if (!parsed.length) return;
    const start = this.bounds().r0,
      column = this.bounds().c0;
    if (column > 1) throw new Error("原文、译文和拼图列为只读列，请在 ID 或视频链接列粘贴。");
    if (start + parsed.length > MAX_ROWS) throw new Error(`表格最多 ${MAX_ROWS} 行，本次粘贴未写入。`);
    const additions: RecordRow[] = [],
      cells: { rowId: string; field: "displayId" | "url"; value: string }[] = [];
    parsed.forEach((values, offset) => {
      const existing = this.store.state.rows[start + offset],
        row = existing || newRow();
      if (existing?.locked) throw new Error(`第 ${start + offset + 1} 行已锁定，本次粘贴未写入。`);
      if (!existing) additions.push(row);
      const singleLink = values.length === 1 && providerForUrl(values[0].trim());
      const base = singleLink ? 1 : column;
      values.forEach((value, i) => {
        const col = base + i;
        if (col > 1) return;
        const field = col === 0 ? "displayId" : "url";
        if (existing) cells.push({ rowId: row.rowId, field, value });
        else row[field] = value.trim();
      });
      if (!existing) row.provider = providerForUrl(row.url);
    });
    if (cells.length || additions.length) await this.store.command({ type: "edit", cells, additions });
    this.anchor = { row: start, col: column };
    this.focus = {
      row: start + parsed.length - 1,
      col: Math.min(this.colCount() - 1, column + parsed[0].length - 1)
    };
    this.highlight();
  }

  private preview(value: string, note = "") {
    const dialog = document.createElement("dialog");
    dialog.className = "nr-preview";
    const title = document.createElement("strong");
    title.textContent = note || "完整内容（只读）";
    const area = document.createElement("textarea");
    area.readOnly = true;
    area.value = value;
    const close = document.createElement("button");
    close.textContent = "关闭";
    close.onclick = () => dialog.close();
    dialog.append(title, area, close);
    this.host.append(dialog);
    dialog.addEventListener("close", () => dialog.remove());
    dialog.showModal();
  }

  private previewImage(url: string, label: string) {
    if (!isSafeHttpsUrl(url)) {
      this.report("拼图链接协议无效，仅允许 HTTPS 链接。");
      return;
    }
    const dialog = document.createElement("dialog");
    dialog.className = "nr-preview nr-image-preview";
    const title = document.createElement("strong");
    title.textContent = `${label} · 视频关键帧拼图`;
    const imgWrap = document.createElement("div");
    imgWrap.className = "nr-image-preview-wrap";
    const img = document.createElement("img");
    img.src = url;
    img.alt = label;
    img.referrerPolicy = "no-referrer";
    imgWrap.append(img);

    const urlRow = document.createElement("div");
    urlRow.className = "nr-image-preview-url";
    const urlInput = document.createElement("input");
    urlInput.type = "text";
    urlInput.readOnly = true;
    urlInput.value = url;
    const copyBtn = document.createElement("button");
    copyBtn.textContent = "复制链接";
    copyBtn.onclick = () => {
      void navigator.clipboard.writeText(url).then(() => {
        copyBtn.textContent = "已复制";
        setTimeout(() => (copyBtn.textContent = "复制链接"), 1500);
      });
    };
    const openLink = document.createElement("a");
    openLink.href = url;
    openLink.target = "_blank";
    openLink.rel = "noopener noreferrer";
    openLink.className = "nr-link-btn";
    openLink.textContent = "新标签打开";
    const closeBtn = document.createElement("button");
    closeBtn.textContent = "关闭";
    closeBtn.onclick = () => dialog.close();
    urlRow.append(urlInput, copyBtn, openLink, closeBtn);

    dialog.append(title, imgWrap, urlRow);
    this.host.append(dialog);
    dialog.addEventListener("close", () => dialog.remove());
    dialog.showModal();
  }

  dispose() {
    this.disposed = true;
    this.observer.disconnect();
    document.removeEventListener("pointerup", this.endDrag);
  }
}
