/**
 * Single-page PDF viewer with optional thumbnails, links, text selection and download.
 *
 * @author André Kless <andre.kless@web.de>
 * @copyright 2026 André Kless
 * @license MIT
 * @version 2.0.0
 */
export const component = {
  name: "pdf_viewer",
  ccm: "https://cdn.jsdelivr.net/gh/ccmjs/pdf_viewer@v2.0.0/libs/framework/ccm-29.1.0.min.js",
  config: {
    /** PDF URL, relative to the embedding page or absolute (requires CORS across origins). */
    pdf: "https://cdn.jsdelivr.net/gh/ccmjs/pdf_viewer@v2.0.0/resources/demo.pdf",
    /** Optional initial PDF password; otherwise ask in the viewer when needed. */
    password: "",
    /** Remember successful form entries per PDF URL in sessionStorage (same tab/origin). */
    rememberPassword: true,

    /** Initial page, counted from 1; clamped to the document's page range. */
    page: 1,
    /** "page-width" or a number from 0.25 to 4 (1 = 100%). */
    zoom: "page-width",
    /** Show page controls and enable arrow-key navigation (embedding apps can own navigation). */
    navigation: true,
    /** Offer a toggleable thumbnail overview; requires navigation to be enabled. */
    thumbnails: true,
    /** Initially expand the overview on each start; otherwise retain the full page width. */
    thumbnailsOpen: false,

    /** Enable existing internal and external PDF links. */
    links: true,
    /** Select and copy existing PDF text (no OCR). */
    textSelection: true,

    /** Offer downloading; this is not copy protection. */
    download: true,
    /** Suggested download filename. */
    filename: "document.pdf",

    /** PDF.js display API; keep it on the same version as the worker and auxiliary resources. */
    pdfjs: ["ccm.load", "https://cdn.jsdelivr.net/gh/ccmjs/pdf_viewer@v2.0.0/libs/pdfjs/pdf.min.mjs"],
    worker: "https://cdn.jsdelivr.net/gh/ccmjs/pdf_viewer@v2.0.0/libs/pdfjs/pdf.worker.min.mjs",
    /** Character maps, fallback fonts and image codecs, loaded by PDF.js as needed. */
    cMaps: "https://cdn.jsdelivr.net/gh/ccmjs/pdf_viewer@v2.0.0/libs/pdfjs/cmaps/",
    fonts: "https://cdn.jsdelivr.net/gh/ccmjs/pdf_viewer@v2.0.0/libs/pdfjs/standard_fonts/",
    wasm: "https://cdn.jsdelivr.net/gh/ccmjs/pdf_viewer@v2.0.0/libs/pdfjs/wasm/",
    css: ["ccm.load", "https://cdn.jsdelivr.net/gh/ccmjs/pdf_viewer@v2.0.0/libs/pdfjs/pdf_viewer.css", "https://cdn.jsdelivr.net/gh/ccmjs/pdf_viewer@v2.0.0/resources/styles.css"],

    /** Optional async ({ app, page }) handler for internal PDF links; owns navigation when set. */
    onLink: null,
    /** Functions or `["ccm.load", "./extensions.mjs#name"]`, called sequentially with `{ app, type }`. */
    extensions: [],

    /** Interface text. Select #labels.de for German or supply individual overrides. */
    labels: ["ccm.load", "https://cdn.jsdelivr.net/gh/ccmjs/pdf_viewer@v2.0.0/resources/content.mjs#labels.en"],
  },
  Instance: function () {
    /** Loaded PDF.js document proxy, distinct from the browser DOM document. */
    let document;

    /** PDF.js loading task; owns the worker and is destroyed when releasing the document. */
    let loadingTask;

    /** Watches the viewport width to update fit-to-width rendering. */
    let observer;

    /** Document-local thumbnail queue, visibility observer and bounded canvas cache. */
    let previews;

    /** Current action promise, awaited by `destroy()` before releasing resources. */
    let active;

    /** Persistent control and viewport DOM references, rebuilt by `buildUI()`. */
    let ui;

    /** Records a resize during an action so it can be processed after the busy lock is released. */
    let resizePending = false;

    /** Prevents new actions while `destroy()` waits for active work and releases resources. */
    let closing = false;

    /** Cancels the pending PDF.js password request; cleared when the prompt is removed. */
    let cancelPassword;

    /** Currently displayed password form, removed after submission, cancellation or cleanup. */
    let passwordForm;

    /** Distinguishes an intentional password cancellation from a document-loading failure. */
    let passwordCancelled = false;

    /** Blob URL -> revocation timer; `release()` also revokes outstanding downloads. */
    const downloads = new Map();

    /** @type {{page: number, pages: number, zoom: number|string, scale: number}|null}
     * One-based page numbers; `zoom` is the requested mode, `scale` the effective numeric zoom.
     */
    this.state = null;

    /** Transient interaction lock; a password prompt remains usable while busy. */
    this.gui = { busy: false };

    /** Most recent action error, cleared at the beginning of the next accepted action. */
    this.error = null;

    /** Forward the ccmjs initialization lifecycle to extensions. */
    this.init = async () => {
      // Fill missing entries when an embedding page supplies a partial label map.
      const english = await this.ccm.load(component.config.labels[1]);
      this.labels = { ...english, ...this.labels };
      await this.emit("init");
    };

    /** Forward the ccmjs ready lifecycle to extensions. */
    this.ready = async () => this.emit("ready");

    /**
     * Release the previous document and load the current config. Remains pending during
     * password entry; cancellation resolves without a document and emits cancel, not start.
     * Successful event order: before-start -> loaded -> render -> start.
     * @returns {Promise<void>}
     */
    this.start = () => this.run(async () => {
      await this.emit("before-start");
      await release();
      passwordCancelled = false;
      this.state = null;
      buildUI();
      if (!this.pdf) {
        ui.status.textContent = this.labels.missing;
        await this.emit("start");
        return;
      }
      const url = new URL(this.pdf, window.document.baseURI);
      if (!["http:", "https:", "blob:"].includes(url.protocol)) throw new Error("Unsupported PDF URL protocol.");
      const passwordUrl = new URL(url);
      // Fragments identify a view within the same PDF; query parameters may identify another PDF.
      passwordUrl.hash = "";
      const passwordKey = `ccm.pdf_viewer.password:${passwordUrl.href}`;
      /** Access optional session storage; unavailable storage must not prevent opening the PDF. */
      const storedPassword = (operation, value) => {
        if (!this.rememberPassword) return null;
        try { return window.sessionStorage[operation](passwordKey, value); }
        catch { return null; }
      };
      let enteredPassword;
      this.pdfjs.GlobalWorkerOptions.workerSrc = this.worker;
      ui.status.textContent = this.labels.loading;
      loadingTask = this.pdfjs.getDocument({
        url: url.href, password: this.password || storedPassword("getItem") || undefined,
        cMapUrl: this.cMaps, cMapPacked: true,
        standardFontDataUrl: this.fonts, wasmUrl: this.wasm, isEvalSupported: false,
      });
      loadingTask.onPassword = (updatePassword, reason) => {
        if (reason === this.pdfjs.PasswordResponses.INCORRECT_PASSWORD) {
          enteredPassword = undefined;
          storedPassword("removeItem");
        }
        cancelPassword = () => {
          passwordCancelled = true;
          clearPasswordForm();
          // PDF.js accepts an Error to reject its pending password request.
          updatePassword(new Error("PDF opening cancelled."));
        };
        if (closing) { cancelPassword(); return; }
        showPasswordForm((password) => {
          enteredPassword = password;
          updatePassword(password);
        }, reason);
      };
      try {
        document = await loadingTask.promise;
        // Persist only successful interactive entries, never guesses or configured passwords.
        if (enteredPassword !== undefined) storedPassword("setItem", enteredPassword);
      } catch (error) {
        if (!passwordCancelled) throw error;
        await release();
        ui.status.textContent = this.labels.passwordCancelled;
        await this.emit("cancel");
        return;
      } finally {
        enteredPassword = undefined;
        clearPasswordForm();
      }
      this.state = {
        page: Math.min(document.numPages, Math.max(1, Math.trunc(Number(this.page)) || 1)),
        pages: document.numPages,
        zoom: validZoom(this.zoom),
        scale: 1,
      };
      buildThumbnails();
      await this.emit("loaded");
      let lastWidth = ui.viewport.clientWidth;
      // Height changes while swapping pages must not start a resize/render feedback loop.
      observer = new ResizeObserver(() => {
        const width = ui.viewport.clientWidth;
        if (width === lastWidth) return;
        lastWidth = width;
        if (this.gui.busy) resizePending = true;
        else fitAfterResize();
      });
      observer.observe(ui.viewport);
      // Observe before rendering so layout changes during the first page are not missed.
      await render(this.state.page, this.state.zoom);
      await this.emit("start");
    });

    /**
     * Run one action under an interaction lock; overlapping requests resolve without running.
     * Failures update the UI, emit error and reject. Finally always releases the lock and
     * processes a deferred resize. This is a gate, not a queue of navigation requests.
     * @param {Function} action Async work, including its extension events.
     * @returns {Promise<*>} The action result, or undefined when ignored.
     */
    this.run = (action) => {
      if (this.gui.busy || closing) return Promise.resolve();
      this.gui.busy = true;
      updateControls();
      active = (async () => {
        try {
          this.error = null;
          if (ui) ui.status.textContent = "";
          return await action();
        } catch (error) {
          this.error = error;
          if (ui) ui.status.textContent = error.name === "PasswordException" ? this.labels.password : this.labels.error;
          await this.emit("error");
          throw error;
        } finally {
          this.gui.busy = false;
          updateControls();
          if (resizePending && !closing) {
            resizePending = false;
            queueMicrotask(fitAfterResize);
          }
        }
      })();
      return active;
    };

    /**
     * Navigate to a one-based integer page; numeric input strings are accepted.
     * Invalid requests reject without changing the visible page. Same-page requests do nothing.
     * @param {number|string} page Target page number.
     * @returns {Promise<void>}
     */
    this.goToPage = (page) => this.run(async () => {
      if (!document) return;
      page = Number(page);
      if (!Number.isInteger(page) || page < 1 || page > document.numPages)
        throw new RangeError("Page is outside the document.");
      if (page === this.state.page) return;
      await render(page, this.state.zoom);
      await this.emit("page");
    });

    /** @param {number|"page-width"} zoom Numeric zoom (0.25–4) or responsive width fitting.
     * @returns {Promise<void>} Resolves after render and zoom extensions.
     */
    this.setZoom = (zoom) => this.run(async () => {
      if (!document) return;
      await render(this.state.page, validZoom(zoom));
      await this.emit("zoom");
    });

    /** Request a download of the original bytes, retaining encryption; no-op when disabled. */
    this.downloadPdf = () => this.run(async () => {
      if (!this.download || !document) return;
      const bytes = await document.getData();
      const url = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
      const anchor = window.document.createElement("a");
      anchor.href = url;
      anchor.download = this.filename;
      anchor.hidden = true;
      this.element.append(anchor);
      anchor.click();
      anchor.remove();
      // Revoking immediately can race the browser's consumption of the download URL.
      downloads.set(url, setTimeout(() => { URL.revokeObjectURL(url); downloads.delete(url); }, 60000));
      await this.emit("download");
    });

    /**
     * Cancel password entry, wait for active work and release resources before removing the host.
     * Restart is supported afterwards. Do not await this from an extension inside an active action:
     * that action would be waiting for its own completion. Session passwords are retained.
     */
    this.destroy = async () => {
      closing = true;
      try {
        cancelPassword?.();
        await active?.catch(() => {});
        await release();
        this.state = null;
        this.element.removeEventListener("keydown", onKeydown);
        this.element.removeAttribute("role");
        this.element.removeAttribute("aria-label");
        this.element.removeAttribute("aria-busy");
        this.element.replaceChildren();
        ui = null;
        await this.emit("destroy");
      } finally { closing = false; }
    };

    /** Await extensions in config order. A rejection aborts the remaining extensions. */
    this.emit = async (type) => {
      for (const extension of [].concat(this.extensions || []))
        if (extension) await extension({ app: this, type });
    };

    /** Dispose document-owned resources; caller owns visible UI/state and lifecycle events. */
    async function release() {
      clearPasswordForm();
      observer?.disconnect();
      observer = null;
      resizePending = false;
      // Cancel and settle background raster work before disposing its PDF.js document.
      await releaseThumbnails();
      if (loadingTask) await loadingTask.destroy();
      loadingTask = document = null;
      for (const [url, timer] of downloads) { clearTimeout(timer); URL.revokeObjectURL(url); }
      downloads.clear();
    }

    /** Validate explicit zoom without coercion; unlike initial page numbers, zoom is not clamped. */
    function validZoom(zoom) {
      if (zoom === "page-width") return zoom;
      if (!Number.isFinite(zoom) || zoom < 0.25 || zoom > 4) throw new RangeError("Zoom must be page-width or 0.25–4.");
      return zoom;
    }

    /** Consume DOM-handler rejections already reported by run() through the UI and extensions. */
    const handle = (promise) => { promise.catch(() => {}); };

    /** Re-render after resizing only when the current mode follows the available width. */
    const fitAfterResize = () => {
      if (document && this.state?.zoom === "page-width" && !closing) handle(this.setZoom("page-width"));
    };

    /** Build DOM with textContent so labels and PDF-derived strings are never treated as markup. */
    const node = (tag, className, text) => {
      const element = window.document.createElement(tag);
      if (className) element.className = className;
      if (text !== undefined) element.textContent = text;
      return element;
    };

    /** Forget prompt controls/callbacks; does not itself settle the PDF.js password request. */
    const clearPasswordForm = () => {
      passwordForm?.remove();
      passwordForm = null;
      cancelPassword = null;
    };

    /** Resume the existing loading task directly: run() is still locked by start(). */
    const showPasswordForm = (updatePassword, reason) => {
      passwordForm?.remove();
      const form = node("form", "password-form");
      passwordForm = form;
      ui.status.textContent = reason === this.pdfjs.PasswordResponses.INCORRECT_PASSWORD
        ? this.labels.passwordIncorrect : this.labels.password;
      // The document is still loading, but the password controls must remain accessible.
      this.element.setAttribute("aria-busy", "false");
      const label = node("label", "", this.labels.passwordLabel + " ");
      const input = node("input");
      input.type = "password";
      input.autocomplete = "off";
      input.required = true;
      label.append(input);
      const submit = node("button", "", this.labels.unlock);
      submit.type = "submit";
      const cancel = node("button", "", this.labels.cancel);
      cancel.type = "button";
      cancel.addEventListener("click", () => cancelPassword?.());
      form.append(label, submit, cancel);
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        if (!input.checkValidity()) return;
        const password = input.value;
        input.value = "";
        clearPasswordForm();
        ui.status.textContent = this.labels.loading;
        this.element.setAttribute("aria-busy", "true");
        updatePassword(password);
      });
      ui.content.before(form);
      input.focus();
    };

    /** Handle page shortcuts from focused controls and content inside this instance. */
    const onKeydown = (event) => {
      if (!this.navigation) return;
      if (!["ArrowLeft", "ArrowRight"].includes(event.key) || event.defaultPrevented ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const target = event.target;
      if (target.isContentEditable || target.closest("input, textarea, select, [role='textbox']")) return;
      if (!this.state) return;
      event.preventDefault();
      if (this.gui.busy || event.repeat) return;
      const page = this.state.page + (event.key === "ArrowRight" ? 1 : -1);
      if (page < 1 || page > this.state.pages) return;
      // Keep keyboard focus on a persistent element when the page/link is replaced.
      ui.viewport.focus({ preventScroll: true });
      handle(this.goToPage(page));
    };

    /** Rebuild persistent controls on start; render() subsequently replaces only viewport content. */
    const buildUI = () => {
      const root = this.element;
      root.setAttribute("role", "region");
      root.setAttribute("aria-label", this.labels.viewer);
      root.addEventListener("keydown", onKeydown);
      const toolbar = node("div", "toolbar");
      /** Create a toolbar button whose action uses the shared error-reporting path. */
      const button = (label, action) => {
        const element = node("button", "", label);
        element.type = "button";
        element.addEventListener("click", () => handle(action()));
        return element;
      };
      const overview = button(this.labels.thumbnails, async () => {
        setThumbnailsOpen(ui.thumbnails.hidden);
      });
      overview.hidden = !this.thumbnails || !this.navigation;
      overview.setAttribute("aria-expanded", "false");
      const previous = button(this.labels.previous, () => this.goToPage(this.state.page - 1));
      const form = node("form", "page-form");
      const label = node("label", "", this.labels.page + " ");
      const input = node("input");
      input.type = "number";
      input.min = "1";
      input.step = "1";
      input.required = true;
      input.setAttribute("aria-label", this.labels.page);
      label.append(input);
      const count = node("span");
      form.append(label, count);
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        if (!input.checkValidity()) { ui.status.textContent = this.labels.invalidPage; return; }
        handle(this.goToPage(input.value));
      });
      const next = button(this.labels.next, () => this.goToPage(this.state.page + 1));
      const paging = node("div", "page-controls");
      paging.append(previous, form, next);
      paging.hidden = !this.navigation;
      const out = button("−", () => this.setZoom(Math.max(0.25, this.state.scale / 1.25)));
      out.setAttribute("aria-label", this.labels.zoomOut);
      const zoom = node("output", "zoom-value");
      const plus = button("+", () => this.setZoom(Math.min(4, this.state.scale * 1.25)));
      plus.setAttribute("aria-label", this.labels.zoomIn);
      const zoomControls = node("div", "zoom-controls");
      zoomControls.append(out, zoom, plus);
      toolbar.append(overview, paging, zoomControls, button(this.labels.fit, () => this.setZoom("page-width")));
      if (this.download) {
        const download = button(this.labels.download, () => this.downloadPdf());
        download.className = "download";
        toolbar.append(download);
      }
      const status = node("p", "status");
      status.setAttribute("role", "status");
      status.setAttribute("aria-live", "polite");
      const viewport = node("div", "viewport");
      viewport.tabIndex = 0;
      viewport.setAttribute("aria-label", this.labels.viewer);
      if (this.navigation) viewport.setAttribute("aria-keyshortcuts", "ArrowLeft ArrowRight");
      const content = node("div", "viewer-content");
      const thumbnails = node("nav", "thumbnails");
      // The ccmjs instance index keeps aria-controls unique even without Shadow DOM.
      thumbnails.id = `${this.index}-thumbnails`;
      thumbnails.setAttribute("aria-label", this.labels.thumbnails);
      thumbnails.hidden = true;
      overview.setAttribute("aria-controls", thumbnails.id);
      content.append(thumbnails, viewport);
      root.replaceChildren(toolbar, status, content);
      ui = { toolbar, previous, next, input, count, zoom, out, plus, viewport, status,
        content, thumbnails, overview };
      updateControls();
    };

    /** Combine the action lock with page/zoom boundaries; leave password controls enabled. */
    const updateControls = () => {
      if (!ui) return;
      const disabled = this.gui.busy || !this.state;
      for (const control of ui.toolbar.querySelectorAll("button, input")) control.disabled = disabled;
      // Keep focus on a thumbnail during navigation; run() ignores activation while busy.
      for (const entry of previews?.entries || []) entry.button.setAttribute("aria-disabled", String(disabled));
      this.element.setAttribute("aria-busy", String(this.gui.busy));
      if (!this.state) return;
      ui.previous.disabled = disabled || this.state.page === 1;
      ui.next.disabled = disabled || this.state.page === this.state.pages;
      ui.out.disabled = disabled || this.state.scale <= 0.25;
      ui.plus.disabled = disabled || this.state.scale >= 4;
      ui.input.value = this.state.page;
      ui.input.max = this.state.pages;
      ui.count.textContent = ` ${this.labels.of} ${this.state.pages}`;
      ui.zoom.textContent = `${Math.round(this.state.scale * 100)} %`;
    };

    /** Create lightweight page buttons; only visible/nearby pages acquire a raster preview. */
    const buildThumbnails = () => {
      if (!this.thumbnails || !this.navigation) return;
      const session = previews = {
        source: document, entries: [], visible: new Set(), cache: new Map(),
        observer: null, running: null, task: null, stopped: false, open: false, current: null,
      };
      // getPage() may wait for a network range request; cleanup must not wait for that request.
      session.loadingStopped = new Promise(resolve => { session.stopLoading = resolve; });
      const fragment = window.document.createDocumentFragment();
      for (let number = 1; number <= document.numPages; number++) {
        const button = node("button", "thumbnail");
        button.type = "button";
        button.setAttribute("aria-label", `${this.labels.page} ${number}`);
        button.setAttribute("aria-disabled", "true");
        const frame = node("span", "thumbnail-image");
        frame.setAttribute("aria-hidden", "true");
        button.append(frame, node("span", "thumbnail-number", number));
        button.addEventListener("click", () => handle(this.goToPage(number)));
        const entry = { number, button, frame, failed: false };
        session.entries.push(entry);
        fragment.append(button);
      }
      ui.thumbnails.append(fragment);
      session.observer = new IntersectionObserver((entries) => {
        if (session.stopped || !session.open) return;
        for (const observed of entries) {
          const entry = session.entries[Number(observed.target.dataset.page) - 1];
          if (observed.isIntersecting) session.visible.add(entry);
          else session.visible.delete(entry);
        }
        trimThumbnails(session);
        renderThumbnails(session);
      }, { root: ui.thumbnails, rootMargin: "120px" });
      for (const entry of session.entries) entry.button.dataset.page = entry.number;
      setThumbnailsOpen(!!this.thumbnailsOpen);
      selectThumbnail();
    };

    /** Toggle only the overview; the viewport ResizeObserver takes care of fit-to-width. */
    const setThumbnailsOpen = (open) => {
      if (!previews) return;
      previews.open = open;
      ui.thumbnails.hidden = !open;
      ui.overview.setAttribute("aria-expanded", String(open));
      if (open) {
        for (const entry of previews.entries) previews.observer.observe(entry.button);
        revealThumbnail();
      } else {
        previews.observer.disconnect();
        previews.visible.clear();
        previews.task?.cancel();
      }
    };

    /** Keep the active page visible by scrolling this pane only, never the embedding document. */
    const revealThumbnail = () => {
      if (!previews?.open) return;
      const button = previews.entries[this.state.page - 1].button;
      const pane = ui.thumbnails.getBoundingClientRect();
      const item = button.getBoundingClientRect();
      const offset = (start, end, low, high) => start < low ? start - low : end > high ? end - high : 0;
      ui.thumbnails.scrollBy({
        left: offset(item.left, item.right, pane.left, pane.right),
        top: offset(item.top, item.bottom, pane.top, pane.bottom),
      });
    };

    /** Synchronize selection for every navigation path, including links and the public API. */
    const selectThumbnail = () => {
      if (!previews || previews.current === this.state.page) return;
      if (previews.current) previews.entries[previews.current - 1].button.removeAttribute("aria-current");
      previews.current = this.state.page;
      previews.entries[previews.current - 1].button.setAttribute("aria-current", "page");
      revealThumbnail();
    };

    /** Keep at most 24 cached rasters where possible; never evict a currently visible preview. */
    const trimThumbnails = (session) => {
      for (const [entry, canvas] of session.cache) {
        if (session.cache.size <= 24) break;
        if (session.visible.has(entry)) continue;
        canvas.remove();
        canvas.width = canvas.height = 0;
        session.cache.delete(entry);
      }
    };

    /**
     * Render sequentially in the background, independently of the main-page action lock.
     * Fixed-size placeholders avoid scroll jumps. A failed preview retains a usable page button.
     */
    const renderThumbnails = (session) => {
      if (session.running || session.stopped || !session.open) return;
      session.running = (async () => {
        while (!session.stopped && session.open) {
          const entry = [...session.visible].find(entry => !entry.failed && !session.cache.has(entry));
          if (!entry) break;
          let canvas;
          try {
            const page = await Promise.race([session.source.getPage(entry.number), session.loadingStopped]);
            if (session.stopped || !session.open) break;
            if (!session.visible.has(entry)) continue;
            const base = page.getViewport({ scale: 1 });
            const viewport = page.getViewport({ scale: Math.min(128 / base.width, 144 / base.height) });
            const ratio = Math.min(window.devicePixelRatio || 1, 2);
            canvas = node("canvas");
            canvas.width = Math.max(1, Math.floor(viewport.width * ratio));
            canvas.height = Math.max(1, Math.floor(viewport.height * ratio));
            canvas.style.width = `${viewport.width}px`;
            canvas.style.height = `${viewport.height}px`;
            session.task = page.render({ canvasContext: canvas.getContext("2d"), viewport,
              transform: [ratio, 0, 0, ratio, 0, 0], annotationMode: this.pdfjs.AnnotationMode.ENABLE });
            await session.task.promise;
            if (!session.stopped && session.open) {
              entry.frame.replaceChildren(canvas);
              session.cache.set(entry, canvas);
              trimThumbnails(session);
              canvas = null;
            }
          } catch (error) {
            if (!session.stopped && error.name !== "RenderingCancelledException") {
              entry.failed = true;
              entry.frame.textContent = this.labels.thumbnailError;
            }
          } finally {
            session.task = null;
            if (canvas) canvas.width = canvas.height = 0;
          }
        }
      })().finally(() => { session.running = null; });
    };

    /** Retire the session before awaiting it so stale work cannot write into a restarted viewer. */
    const releaseThumbnails = async () => {
      const session = previews;
      previews = null;
      if (!session) return;
      session.stopped = true;
      session.stopLoading();
      session.observer.disconnect();
      session.task?.cancel();
      await session.running;
      for (const canvas of session.cache.values()) canvas.width = canvas.height = 0;
      session.cache.clear();
      session.visible.clear();
    };

    /**
     * Build one complete page off-DOM, then commit it and its state together before emitting render.
     * Call only inside run(). A layer failure preserves the previous visible page and state.
     * @param {number} number One-based page number.
     * @param {number|"page-width"} zoom Validated zoom value.
     */
    const render = async (number, zoom) => {
      ui.status.textContent = this.labels.rendering;
      const page = await document.getPage(number);
      // Convert PDF points (72/inch) to CSS pixels (96/inch); 32 matches viewport's 16px side padding.
      const base = page.getViewport({ scale: 96 / 72 });
      const scale = zoom === "page-width"
        ? Math.min(4, Math.max(0.25, (ui.viewport.clientWidth - 32) / base.width)) : zoom;
      const viewport = page.getViewport({ scale: scale * 96 / 72 });
      const sheet = node("div", "pdf-page");
      sheet.style.width = `${viewport.width}px`;
      sheet.style.height = `${viewport.height}px`;
      sheet.style.setProperty("--scale-factor", viewport.scale);
      // Non-default PDF user units must also scale the text overlay, not only the raster canvas.
      sheet.style.setProperty("--total-scale-factor", viewport.scale * viewport.userUnit);
      sheet.setAttribute("aria-label", `${this.labels.page} ${number} ${this.labels.of} ${document.numPages}`);
      const canvas = node("canvas");
      // Cap raster memory, while retaining full CSS dimensions and selectable text.
      const ratio = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(16000000 / (viewport.width * viewport.height)));
      canvas.width = Math.max(1, Math.floor(viewport.width * ratio));
      canvas.height = Math.max(1, Math.floor(viewport.height * ratio));
      canvas.style.width = `${viewport.width}px`;
      canvas.style.height = `${viewport.height}px`;
      sheet.append(canvas);
      await page.render({ canvasContext: canvas.getContext("2d"), viewport,
        transform: [ratio, 0, 0, ratio, 0, 0], annotationMode: this.pdfjs.AnnotationMode.ENABLE }).promise;
      if (this.textSelection) {
        const container = node("div", "textLayer");
        sheet.append(container);
        await new this.pdfjs.TextLayer({
          textContentSource: await page.getTextContent(), container, viewport,
        }).render();
      }
      if (this.links) {
        // A link-only overlay intentionally omits form widgets, scripts and annotation editing.
        const layer = node("div", "link-layer");
        for (const annotation of await page.getAnnotations({ intent: "display" })) {
          if (annotation.subtype !== "Link") continue;
          const link = node("a", "pdf-link");
          if (annotation.url) {
            const url = new URL(annotation.url, window.document.baseURI);
            if (!["http:", "https:", "mailto:", "tel:"].includes(url.protocol)) continue;
            link.href = url.href;
            link.target = "_blank";
            link.rel = "noopener noreferrer";
            link.setAttribute("aria-label", url.href);
          } else if (annotation.dest || ["NextPage", "PrevPage", "FirstPage", "LastPage"].includes(annotation.action)) {
            link.href = "#";
            link.setAttribute("aria-label", this.labels.link);
            link.addEventListener("click", (event) => {
              event.preventDefault();
              handle(followLink(annotation));
            });
          } else continue;
          const [x1, y1] = viewport.convertToViewportPoint(annotation.rect[0], annotation.rect[1]);
          const [x2, y2] = viewport.convertToViewportPoint(annotation.rect[2], annotation.rect[3]);
          Object.assign(link.style, { left: `${Math.min(x1, x2)}px`, top: `${Math.min(y1, y2)}px`,
            width: `${Math.abs(x2 - x1)}px`, height: `${Math.abs(y2 - y1)}px` });
          layer.append(link);
        }
        sheet.append(layer);
      }
      ui.viewport.replaceChildren(sheet);
      ui.viewport.scrollTo(0, 0);
      Object.assign(this.state, { page: number, zoom, scale });
      selectThumbnail();
      ui.status.textContent = "";
      await this.emit("render");
    };

    /** Resolve named/explicit destinations or supported page actions; preserve the user's zoom. */
    const followLink = async (annotation) => {
      const navigation = await this.run(async () => {
        let number;
        if (annotation.dest) {
          const destination = typeof annotation.dest === "string"
            ? await document.getDestination(annotation.dest) : annotation.dest;
          if (!destination) return;
          // PDF destinations use zero-based indices or indirect page references; our API is one-based.
          number = Number.isInteger(destination[0]) ? destination[0] + 1
            : await document.getPageIndex(destination[0]) + 1;
        } else {
          number = { NextPage: this.state.page + 1, PrevPage: this.state.page - 1,
            FirstPage: 1, LastPage: document.numPages }[annotation.action];
        }
        if (!Number.isInteger(number) || number < 1 || number > document.numPages) return;
        if (typeof this.onLink === "function") return { handler: this.onLink, page: number, source: document };
        await render(number, this.state.zoom);
        await this.emit("page");
      });
      // Release the viewer's action lock before the host calls goToPage().
      if (navigation && navigation.source === document && !closing)
        await navigation.handler({ app: this, page: navigation.page });
    };
  },
};
