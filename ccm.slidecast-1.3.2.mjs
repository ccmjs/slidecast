/**
 * PDF slidecasts with optional audio, descriptions and interleaved ccmjs apps.
 *
 * Reading guide:
 * - `config` defines input; `start()` clones it into a serializable state snapshot.
 * - `run()` gates slidecast actions; `show()` coordinates the viewer and slide content.
 * - `withIdleViewer()` bridges the PDF viewer's independent interaction lock.
 * - `release()`/`destroy()` own child instances, audio and pending autoplay timers.
 *
 * One PDF viewer is reused throughout a session. Embedded apps are started lazily
 * and cached by sequence index. Neither child instances nor DOM nodes enter `state`.
 * PDF page numbers start at 1; sequence indices start at 0 and include app steps.
 *
 * @author André Kless <andre.kless@web.de>
 * @copyright 2026 André Kless
 * @license MIT
 * @version 1.3.2
 */

export const component = {
  name: "slidecast",
  ccm: "https://cdn.jsdelivr.net/gh/ccmjs/slidecast@v1.3.2/libs/framework/ccm-29.1.0.min.js",
  config: {
    /** Component factory, not a started instance; `start()` supplies its `host` and `config`.
     * The pinned viewer loads its own library resources and stylesheets from versioned CDN URLs.
     */
    pdf_viewer: ["ccm.component", "https://cdn.jsdelivr.net/gh/ccmjs/slidecast@v1.3.2/libs/pdf_viewer/ccm.pdf_viewer-2.0.0.min.mjs"],
    /** `https://cdn.jsdelivr.net/gh/ccmjs/slidecast@v1.3.2/` paths are local before the publishing pipeline rewrites them. */
    css: ["ccm.load", "https://cdn.jsdelivr.net/gh/ccmjs/slidecast@v1.3.2/resources/styles.css"],
    /** Input PDF; only needed for automatic sequences or entries containing `page`. */
    pdf: "https://cdn.jsdelivr.net/gh/ccmjs/pdf_viewer@v2.0.0/resources/demo.pdf",
    /** PDF-viewer options. `start()` always owns `pdf`, `parent`, `navigation` and `onLink`. */
    viewer: {
      navigation: false, links: true, download: true,
      /** Overview of PDF pages in the sequence; image and app steps have no PDF preview. */
      thumbnails: true, thumbnailsOpen: false,
      /** Defer toolbar CSS until the PDF viewer can load it in its own shadow root. */
      ignore: { pdfToolbarCSS: ["ccm.load", "https://cdn.jsdelivr.net/gh/ccmjs/slidecast@v1.3.2/resources/pdf-toolbar.css"] },
    },
    /** ccmjs skips dependency resolution inside `ignore`, preserving lazy app definitions.
     * An empty `ignore.slides` array generates one entry per PDF page. A nonempty array is
     * the complete sequence, not a set of overrides for automatically generated pages.
     */
    ignore: { slides: [] },
    /** Show a per-slide placeholder only; no commenting service is implemented yet. */
    comments: false,
    /** Initial autoplay choice; the learner can change it using the persistent GUI switch. */
    autoplay: false,
    /** Pause after audio ends, in milliseconds (0–2147483647); no timer on silent slides. */
    autoplayDelay: 1000,
    /** English by default. Select `#labels.de` for German or override individual labels. */
    labels: ["ccm.load", "https://cdn.jsdelivr.net/gh/ccmjs/slidecast@v1.3.2/resources/content.mjs#labels.en"],
    /** Functions (or `ccm.load`-resolved functions) invoked in order with `{ app, type }`.
     * Lifecycle events: `init`, `ready`, `before-start`, `render`, `start`, `change`, `error`, `destroy`.
     */
    extensions: [],
  },
  Instance: function () {
    /** PDF-viewer child instance, reused across PDF slides and released by `start()` or `destroy()`. */
    let viewer;

    /** Last accepted `viewer.run()` promise; awaited before submitting another viewer action. */
    let viewerAction;

    /** Original child `goToPage()`, used only by `show()`. Thumbnail requests go through Slidecast. */
    let renderPage;

    /** Persistent DOM references created by `build()` and cleared after successful destruction. */
    let ui;

    /** Current slidecast action promise; `destroy()` waits for it before final cleanup. */
    let active;

    /** Prevent new actions while `destroy()` waits for pending work and releases resources. */
    let closing = false;

    /** Single delayed autoplay transition, cancelled on replay, seek or teardown. */
    let advanceTimer;

    /** Listener preference, shared by this instance's audio elements, including after restart.
     * Kept outside content state; a new instance starts at normal speed (1×).
     */
    let playbackRate = 1;

    /** Native player volume (0–1), retained across this instance's slides and restarts. */
    let volume = 1;

    /** Keep the listener's mute choice independently of the selected volume. */
    let muted = false;

    /** Sequence index -> started child instance. Repeated app entries stay independent. */
    const apps = new Map();

    /** @type {SlidecastState|null} `null` before initialization and after successful destruction. */
    this.state = null;

    /** Slidecast interaction lock; PDF zoom/rendering has a separate child lock. */
    this.gui = { busy: false };

    /** Last action failure, cleared when the next action is accepted. */
    this.error = null;

    /** Fill in omitted `labels` before extensions inspect the instance. */
    this.init = async () => {
      const english = await this.ccm.load(component.config.labels[1]);
      this.labels = { ...english, ...this.labels };
      await this.emit("init");
    };

    /** Forward the ccmjs `ready` lifecycle to extensions. */
    this.ready = async () => this.emit("ready");

    /**
     * Restart from `config`, disposing the previous session first. PDF-only input expands
     * to all pages; image/app-only sequences do not instantiate a PDF viewer.
     * On success: `before-start` -> `render` -> `start`. The slide entries are cloned into `state`, so
     * editing a `getValue()` snapshot does not change the running sequence.
     * A PDF password prompt keeps this pending; cancellation resolves with `null` state.
     * @returns {Promise<void>} Resolves after `render` and `start` extensions; rejects on failure.
     */
    this.start = () => run(async () => {
      await this.emit("before-start");
      await release();
      this.state = null;
      build();
      if (!Number.isFinite(this.autoplayDelay) || this.autoplayDelay < 0 || this.autoplayDelay > 2147483647)
        throw new RangeError("autoplayDelay must be a non-negative timer duration in milliseconds.");
      const input = structuredClone(this.ignore?.slides || []);
      if (!Array.isArray(input)) throw new TypeError("ignore.slides must be an array.");
      if (input.length === 0 || input.some(slide => slide?.page !== undefined)) {
        const options = { ...component.config.viewer, ...this.viewer };
        // Viewer 2.0.0 builds previews only with navigation enabled. Once built,
        // connectViewer() keeps the overview and transfers navigation to Slidecast.
        viewer = await this.pdf_viewer.instance({ ...options, pdf: this.pdf,
          navigation: options.thumbnails !== false, parent: this, onLink: navigateToPage,
          slidecastToolbarCSS: this.ignore?.pdfToolbarCSS ?? options.ignore.pdfToolbarCSS }, ui.pdf);
        // Adapt the pinned viewer's public run() method without editing the dependency.
        // Install before start(), so initial rendering and deferred resizes are tracked too.
        // Keep its return value/locking semantics; an ignored call resolves immediately
        // and must never replace the promise of the actual operation still in progress.
        viewerAction = null;
        if (typeof viewer.run === "function") {
          const run = viewer.run.bind(viewer);
          viewer.run = action => {
            const busy = viewer.gui.busy;
            const pending = run(action);
            if (!busy) viewerAction = pending;
            // Without a viewer shadow root its toolbar lock also touches our controls.
            if (ui?.paging && !viewer.root) {
              controls();
              return pending.finally(controls);
            }
            return pending;
          };
        }
        // The toolbar exists before PDF loading (including a password prompt) finishes.
        // Mount our controls as soon as the viewer builds it, before the next paint.
        const toolbarObserver = new MutationObserver(() => {
          if (mountViewerToolbar()) toolbarObserver.disconnect();
        });
        if (viewer.element) toolbarObserver.observe(viewer.element, { childList: true });
        try { await viewer.start(); }
        finally { toolbarObserver.disconnect(); }
        if (!viewer.state) { ui.status.textContent = this.labels.pdfNotOpened; return; }
        connectViewer();
      }
      const slides = input.length ? input : Array.from({ length: viewer.state.pages }, (_, i) => ({ page: i + 1 }));
      validate(slides);
      this.state = { pdf: this.pdf, index: 0, slides };
      // Keep PDF numbering while excluding pages omitted by a custom sequence.
      const pages = new Set(slides.map(slide => slide.page));
      for (const preview of viewer?.element?.querySelectorAll(".thumbnail") || [])
        preview.hidden = !pages.has(Number(preview.dataset.page));
      await show(0);
      await this.emit("start");
    });

    /**
     * Await extensions in `config.extensions` order; the first rejection stops further callbacks.
     * Events emitted by `run()` are inside its lock. Navigation from such a callback
     * is ignored, and awaiting `destroy()` there would wait on the callback itself.
     * @param {string} type Lifecycle or action event name.
     * @returns {Promise<void>}
     */
    this.emit = async type => {
      for (const extension of [].concat(this.extensions || []))
        if (extension) await extension({ app: this, type });
    };

    /**
     * Navigate within the mixed sequence. Bounds/type errors reject; the current step
     * and calls without `state` are no-ops. Successful changes emit `render`, then `change`.
     * If rendering fails, try to restore the previous step and preserve the original
     * error even if that restoration fails too. Audio restarts from the beginning.
     * @param {number} index Zero-based integer; app steps count as entries.
     * @returns {Promise<void>} Resolves once the accepted navigation completes.
     */
    this.goTo = index => run(async () => {
      if (!this.state) return;
      if (!Number.isInteger(index) || index < 0 || index >= this.state.slides.length) throw new RangeError("Invalid step.");
      if (index === this.state.index) return;
      const previous = this.state.index;
      try { await show(index); }
      catch (error) { await show(previous).catch(() => {}); throw error; }
      await this.emit("change");
    });

    /**
     * Return a deep snapshot without DOM nodes, running apps or their internal state.
     * Restore via `pdf` and `ignore.slides`, then call `await start()` and `await goTo(snapshot.index)`.
     * @returns {SlidecastState|null}
     */
    this.getValue = () => structuredClone(this.state);

    /**
     * Stop autoplay immediately, block new actions and release the current session.
     * Destroy the known PDF viewer first to settle any pending password prompt, then
     * wait for the slidecast action. A viewer created during that wait is handled by
     * `release()`. Successful cleanup clears `state` and the DOM and emits `destroy`; restart is allowed.
     * Do not await this from an extension running inside an active slidecast action.
     * @returns {Promise<void>} Rejects if child cleanup or the destroy extension fails.
     */
    this.destroy = async () => {
      closing = true;
      pause();
      try {
        // Cancel a pending PDF password prompt before waiting for slidecast.start().
        const pendingViewer = viewer;
        await pendingViewer?.destroy();
        await active?.catch(() => {});
        if (viewer === pendingViewer) {
          pendingViewer?.host?.remove();
          if (pendingViewer && this.children) delete this.children[pendingViewer.index];
          viewer = null;
        }
        await release();
        this.state = null;
        this.element.replaceChildren();
        ui = null;
        await this.emit("destroy");
      } finally { closing = false; }
    };

    /**
     * Accept one slidecast action at a time; concurrent requests resolve as no-ops.
     * Errors are stored, displayed, emitted and rethrown. DOM/timer handlers consume
     * those rejections because reporting has already happened here.
     * The lock includes extension callbacks and is released even when they reject.
     * @param {Function} action Async action body.
     * @returns {Promise<*>} Action result, or undefined for an ignored request.
     */
    const run = action => {
      if (closing || this.gui.busy) return Promise.resolve();
      this.gui.busy = true;
      controls();
      active = (async () => {
        try {
          this.error = null;
          if (ui) ui.status.textContent = "";
          return await action();
        } catch (error) {
          this.error = error;
          if (ui) ui.status.textContent = this.labels.error + error.message;
          await this.emit("error");
          throw error;
        } finally { this.gui.busy = false; controls(); }
      })();
      return active;
    };

    /** Apply lock and sequence bounds to navigation; tolerate absent UI during teardown. */
    const controls = () => {
      if (!ui) return;
      const disabled = this.gui.busy || !this.state;
      ui.previous.disabled = disabled || this.state.index === 0;
      ui.next.disabled = disabled || this.state.index === this.state.slides.length - 1;
      ui.input.disabled = disabled;
      // The listener must be able to disable autoplay even while a slide is loading.
      ui.autoplay.checked = Boolean(this.autoplay);
      ui.autoplay.disabled = closing;
      if (this.state) {
        ui.input.value = this.state.index + 1;
        ui.input.max = this.state.slides.length;
      }
      ui.root.setAttribute("aria-busy", String(this.gui.busy));
    };

    /**
     * Dispose owned children on restart/teardown. `Promise.allSettled()` ensures every child is
     * visited even if one `destroy()` rejects. Hosts and ccmjs parent references are
     * removed in `finally`; the first cleanup failure is rethrown after all attempts.
     * UI and `state` reset and lifecycle events belong to the caller.
     */
    const release = async () => {
      pause();
      ui?.resize.disconnect();
      const children = [...apps.values()];
      apps.clear();
      if (viewer) children.push(viewer);
      viewer = null;
      renderPage = null;
      const results = await Promise.allSettled(children.map(async child => {
        try { await child.destroy?.(); }
        finally { child.host?.remove(); if (this.children) delete this.children[child.index]; }
      }));
      const failed = results.find(result => result.status === "rejected");
      if (failed) throw failed.reason;
    };

    /** Stop slide-owned audio and delayed navigation; embedded apps own their media. */
    const pause = () => {
      cancelAdvance();
      ui?.details.querySelectorAll("audio").forEach(audio => {
        // Media preference events are queued: capture a change even if navigation
        // starts in the same task, before that event has reached our listener.
        rememberAudio(audio);
        audio.pause();
      });
    };

    /** Cancel the pending autoplay transition, if any. */
    const cancelAdvance = () => { clearTimeout(advanceTimer); advanceTimer = undefined; };

    /**
     * Read the native player's listener preferences. Both queued media events and
     * teardown use this helper; late events from detached players are ignored.
     * @param {HTMLAudioElement} audio Player whose settings may have changed.
     */
    const rememberAudio = audio => {
      if (ui?.details.querySelector("audio") !== audio) return;
      playbackRate = audio.playbackRate;
      volume = audio.volume;
      muted = audio.muted;
    };

    /** Rebuild the persistent shell; `show()` replaces only the active step's content. */
    const build = () => {
      const root = node("section", "slidecast");
      root.setAttribute("aria-label", "Slidecast");
      root.tabIndex = 0;
      root.setAttribute("aria-keyshortcuts", "ArrowLeft ArrowRight Plus - , . a");
      const nav = node("nav", "slidecast-nav");
      nav.setAttribute("aria-label", this.labels.navigation);
      const button = (label, delta) => {
        const el = node("button", "", label);
        el.type = "button";
        toolbarIcon(el, delta < 0 ? "‹" : "›");
        el.addEventListener("click", () => this.goTo(this.state.index + delta).catch(() => {}));
        return el;
      };
      const previous = button(this.labels.previous, -1), next = button(this.labels.next, 1);
      const form = node("form", "slidecast-step-form");
      form.noValidate = true;
      const label = node("label");
      label.append(node("span", "", this.labels.step + " "));
      const input = node("input");
      input.type = "number";
      input.min = input.step = "1";
      input.required = true;
      input.setAttribute("aria-label", this.labels.step);
      label.append(input);
      const progress = node("output");
      progress.setAttribute("aria-live", "polite");
      form.append(label, progress);
      form.addEventListener("submit", event => {
        event.preventDefault();
        if (closing || this.gui.busy || !this.state) return;
        if (!input.checkValidity()) { ui.status.textContent = this.labels.invalidStep; return; }
        // The displayed number is one-based and includes embedded app steps.
        const navigation = this.goTo(input.valueAsNumber - 1);
        // Disabled inputs lose focus during rendering. Use the persistent shell
        // so arrow/audio shortcuts work immediately after submitting with Enter.
        root.focus({ preventScroll: true });
        navigation.catch(() => {});
      });
      nav.append(previous, form, next);
      const playback = node("div", "slidecast-playback");
      const autoplayLabel = node("label", "slidecast-autoplay");
      const autoplay = node("input");
      autoplay.type = "checkbox";
      autoplayLabel.title = this.labels.autoplayDescription;
      autoplayLabel.dataset.icon = "▶";
      autoplay.setAttribute("aria-label", this.labels.autoplay);
      autoplay.setAttribute("aria-keyshortcuts", "a");
      autoplay.addEventListener("change", () => {
        if (closing || ui?.autoplay !== autoplay) return;
        setAutoplay(autoplay.checked);
      });
      const shortcut = node("kbd", "", "A");
      shortcut.setAttribute("aria-hidden", "true");
      autoplayLabel.append(autoplay, node("span", "", this.labels.autoplay), shortcut);
      playback.append(autoplayLabel);
      const status = node("p", "slidecast-status");
      status.setAttribute("role", "status");
      const pdf = node("div", "slidecast-pdf"), image = node("img", "slidecast-image");
      const embedded = node("div", "slidecast-app"), details = node("div", "slidecast-details");
      const notes = node("div"), audio = buildAudio();
      const audioHelp = node("div", "slidecast-audio-help", this.labels.audioShortcuts);
      details.append(notes);
      root.addEventListener("keydown", keydown);
      const toolbar = node("div", "slidecast-toolbar");
      toolbar.append(nav, playback);
      root.append(toolbar, status, pdf, image, embedded, details);
      this.element.replaceChildren(root);
      // Observe width only. Changes to the PDF or the expanded tools can change height.
      let lastWidth;
      const resize = new ResizeObserver(([entry]) => {
        if (lastWidth === entry.contentRect.width) return;
        lastWidth = entry.contentRect.width;
        fitToolbar();
      });
      resize.observe(root);
      ui = { resize, root, toolbar, nav, playback, previous, next, input, progress, autoplay, status, pdf, image, embedded, details, notes, audio, audioHelp };
      image.hidden = embedded.hidden = true;
      controls();
    };

    /** Build a DOM node using plain text; only `description()` handles HTML input. */
    const node = (tag, className, text) => {
      const el = document.createElement(tag);
      if (className) el.className = className;
      if (text !== undefined) el.textContent = text;
      return el;
    };

    /** Preserve a button's localized name when its caption gives way to an icon. */
    const toolbarIcon = (button, icon) => {
      const caption = button.textContent;
      button.title = caption;
      button.setAttribute("aria-label", caption);
      button.dataset.icon = icon;
      button.replaceChildren(node("span", "slidecast-caption", caption));
    };

    /** Measure the visible toolbar with the actual labels and enabled PDF tools. */
    const fitToolbar = () => {
      if (!ui) return;
      const pdf = ui.toolbar.hidden;
      const bar = pdf ? ui.paging.parentNode : ui.toolbar;
      if (!bar.clientWidth) return;
      if (ui.more) {
        if (ui.overview.parentNode === ui.tools) ui.paging.before(ui.overview);
        ui.more.hidden = true;
        ui.tools.removeAttribute("popover");
      }
      ui.root.removeAttribute("data-compact");
      bar.removeAttribute("data-compact");
      if (bar.scrollWidth <= bar.clientWidth) return;
      // Prefer captions, then navigation arrows, then icons for the PDF tools.
      // Measure each layout in both style scopes before giving up more text.
      const layouts = pdf ? ["tight", "arrows", "tools", "short", "minimal"] : ["tight", "arrows", "short", "minimal"];
      for (const layout of layouts) {
        ui.root.dataset.compact = bar.dataset.compact = layout;
        if (bar.scrollWidth <= bar.clientWidth) return;
      }
      if (pdf) {
        ui.tools.popover = "auto";
        ui.more.hidden = false;
        if (bar.scrollWidth > bar.clientWidth) ui.tools.prepend(ui.overview);
      }
    };

    /**
     * Apply the same autoplay behavior for the checkbox and its keyboard shortcut.
     * This stays outside the navigation lock so opt-out takes effect during loading;
     * `show()` rechecks the current choice before starting audio.
     * @param {boolean} enabled Listener's current autoplay choice.
     */
    const setAutoplay = enabled => {
      this.autoplay = enabled;
      ui.autoplay.checked = enabled;
      cancelAdvance();
      if (!enabled) pause();
      else if (!this.gui.busy) playAudio();
    };

    /**
     * Route shortcuts within this instance, including the viewer's shadow DOM.
     * Inputs and embedded apps own their keys. Native media keeps its arrow keys;
     * only the slide-owned audio also accepts our speed/seek shortcuts.
     * `Shift` is allowed for `+` because some keyboard layouts require it.
     * @param {KeyboardEvent} event Bubbling `keydown` event from the current shell.
     */
    const keydown = event => {
      const navigation = ["ArrowLeft", "ArrowRight"].includes(event.key);
      const autoplayShortcut = event.key.toLowerCase() === "a";
      if ((!navigation && !autoplayShortcut && !["+", "-", ",", "."].includes(event.key)) || event.defaultPrevented ||
          event.altKey || event.ctrlKey || event.metaKey || (event.shiftKey && event.key !== "+")) return;
      const path = event.composedPath();
      const audio = ui.details.querySelector("audio");
      if (path.includes(ui.embedded) || path.some(target => target instanceof Element &&
          (target.isContentEditable || (target.matches("input, textarea, select, video, [role='textbox'], [role='slider'], [role='spinbutton']") &&
           !(autoplayShortcut && target === ui.autoplay)) ||
           (target.matches("audio") && (navigation || target !== audio))))) return;
      if ((!this.state && !autoplayShortcut) || (!navigation && !autoplayShortcut && !audio)) return;
      event.preventDefault();
      if (closing || event.repeat) return;
      if (autoplayShortcut) { setAutoplay(!this.autoplay); return; }
      if (this.gui.busy) return;
      if (!navigation) { audioShortcut(audio, event.key); return; }
      const index = this.state.index + (event.key === "ArrowRight" ? 1 : -1);
      if (index < 0 || index >= this.state.slides.length) return;
      // Focus survives hiding the PDF or replacing the current slide's content.
      ui.root.focus({ preventScroll: true });
      this.goTo(index).catch(() => {});
    };

    /**
     * Adjust speed by 0.25 (bounded to 0.25–4×), or seek by ten seconds.
     * Seeking waits for finite metadata, clamps to the recording and preserves
     * paused/playing state. Cancel autoplay immediately, before the `seeking` event.
     * @param {HTMLAudioElement} audio Current slide-owned player.
     * @param {string} key One of `+`, `-`, `,` or `.`.
     */
    const audioShortcut = (audio, key) => {
      if (key === "+" || key === "-") {
        playbackRate = Math.max(0.25, Math.min(4, Math.round((audio.playbackRate + (key === "+" ? 0.25 : -0.25)) * 100) / 100));
        audio.defaultPlaybackRate = audio.playbackRate = playbackRate;
      } else if (audio.readyState >= 1 && Number.isFinite(audio.duration) && audio.duration > 0) {
        cancelAdvance();
        audio.currentTime = Math.max(0, Math.min(audio.duration, audio.currentTime + (key === "." ? 10 : -10)));
      }
    };

    /**
     * Map a PDF link or thumbnail to the mixed sequence before changing the viewer.
     * Prefer the current occurrence of a duplicated page, otherwise the first one.
     * Requests during a Slidecast action are ignored; `show()` waits for PDF actions.
     * @param {{page: number}} target One-based PDF page, independent of step numbering.
     */
    const navigateToPage = async ({ page }) => {
      if (closing || this.gui.busy || !this.state) return;
      const index = this.state.slides[this.state.index].page === page ? this.state.index
        : this.state.slides.findIndex(slide => slide.page === page);
      if (index < 0) { ui.status.textContent = this.labels.missingLinkTarget; return; }
      await this.goTo(index);
      ui?.root.focus({ preventScroll: true });
    };

    /**
     * Adapter for the pinned PDF Viewer 2.0.0, whose overview requires `navigation`
     * during `start()` and whose preview buttons call its public `goToPage()` method.
     * Retain that renderer for `show()`, then route child requests to `navigateToPage()`
     * to avoid recursive rendering and keep audio, prose and comments synchronized.
     * After thumbnail creation, `navigation = false` disables the child's arrow handler.
     * The shared toolbar handles navigation across the full sequence.
     */
    const connectViewer = () => {
      const child = viewer;
      renderPage = child.goToPage.bind(child);
      child.goToPage = page => viewer === child ? navigateToPage({ page: Number(page) }) : Promise.resolve();
      child.navigation = false;
    };

    /** Install sequence navigation in place of the pinned viewer's PDF-only page controls. */
    const mountViewerToolbar = () => {
      const paging = viewer?.element?.querySelector(".toolbar > .page-controls");
      if (!paging) return false;
      paging.hidden = true;
      ui.paging = paging;
      const bar = paging.parentNode;
      bar.classList.add("slidecast-pdf-toolbar");
      const overview = ui.overview = bar.querySelector("[aria-expanded]");
      const zoom = bar.querySelector(".zoom-controls");
      const fit = zoom.nextElementSibling;
      const download = bar.querySelector(".download");
      toolbarIcon(overview, "▦");
      toolbarIcon(fit, "↔");
      if (download) toolbarIcon(download, "⤓");
      for (const button of zoom.querySelectorAll("button")) button.title = button.getAttribute("aria-label");

      // Keep the original PDF controls and listeners when the group becomes a popover.
      const tools = ui.tools = node("div", "slidecast-pdf-tools");
      const more = ui.more = node("button", "slidecast-more", "⋯");
      more.type = "button";
      more.title = this.labels.moreTools;
      more.setAttribute("aria-label", this.labels.moreTools);
      more.popoverTargetElement = tools;
      more.hidden = true;
      bar.append(more, tools);
      tools.append(zoom, fit);
      if (download) tools.append(download);
      if (viewer.root) {
        // Slotted controls keep the Slidecast stylesheet and stay outside the viewer's busy lock.
        for (const [control, name] of [[ui.nav, "navigation"], [ui.playback, "autoplay"]]) {
          const slot = node("slot");
          control.slot = slot.name = name;
          if (control === ui.nav) paging.after(slot);
          else paging.parentNode.append(slot);
        }
      }
      placeToolbar(true);
      return true;
    };

    /** Move the same controls between the PDF toolbar and the toolbar for image and app steps. */
    const placeToolbar = pdf => {
      const useViewer = pdf && !!ui.paging;
      if (ui.toolbar.hidden === useViewer) return;
      if (!useViewer) ui.toolbar.append(ui.nav, ui.playback);
      else if (viewer.root) viewer.host.append(ui.nav, ui.playback);
      else {
        ui.paging.after(ui.nav);
        ui.paging.parentNode.append(ui.playback);
      }
      ui.toolbar.hidden = useViewer;
      fitToolbar();
    };

    /**
     * Validate the complete sequence before showing it. PDF bounds require a loaded
     * viewer; this checks metadata, not remote media availability or app validity.
     * @param {Slide[]} slides Cloned config entries or generated PDF entries.
     * @throws {TypeError|RangeError|Error} Invalid entry, URL, page or empty sequence.
     */
    const validate = slides => {
      if (!Array.isArray(slides) || !slides.length) throw new Error("No slides available.");
      for (const slide of slides) {
        if (!slide || typeof slide !== "object") throw new TypeError("Invalid slide entry.");
        if ([slide.page !== undefined, slide.image !== undefined, slide.app !== undefined].filter(Boolean).length !== 1)
          throw new TypeError("Each entry must specify exactly one of page, image or app.");
        if (slide.page !== undefined && (!Number.isInteger(slide.page) || slide.page < 1 || slide.page > (viewer?.state?.pages || 0)))
          throw new RangeError("PDF page is outside the document.");
        if (slide.app !== undefined && (!Array.isArray(slide.app) || slide.app[0] !== "ccm.start"))
          throw new TypeError("Apps must be a ccm.start dependency.");
        for (const key of ["image", "audio"]) if (slide[key] !== undefined) mediaURL(slide[key]);
        if (slide.description !== undefined && typeof slide.description !== "string") throw new TypeError("Description must be a string.");
      }
    };

    /** Resolve against the embedding document, allowing only HTTP(S) and Blob URLs. */
    const mediaURL = value => {
      if (typeof value !== "string" || !value.trim()) throw new TypeError("Empty media URL.");
      const url = new URL(value, document.baseURI);
      if (!["http:", "https:", "blob:"].includes(url.protocol)) throw new TypeError("Invalid media URL.");
      return url.href;
    };

    /**
     * Render one validated entry under the caller's action lock. Reuse the PDF viewer
     * or a cached app, switch audio and rebuild prose/comments, then commit `state.index` and emit `render`.
     * PDF rendering and child-app start are awaited; image/audio downloads are not.
     * A failure can leave partial DOM changes; `goTo()` attempts to restore the old step.
     * @param {number} index Valid zero-based position in state.slides.
     */
    const show = async index => {
      const slide = this.state.slides[index];
      pause();
      // Restore the viewer's measurable layout before fitting a PDF page after an app/image.
      placeToolbar(slide.page !== undefined);
      ui.pdf.hidden = slide.page === undefined;
      if (slide.page !== undefined) {
        await withIdleViewer(() => renderPage(slide.page));
        if (closing) return;
        if (viewer.state.zoom === "page-width") await withIdleViewer(() => viewer.setZoom("page-width"));
        if (closing) return;
      }
      let app;
      if (slide.app) {
        app = apps.get(index);
        if (!app) {
          ui.embedded.hidden = false;
          const host = node("div");
          ui.embedded.replaceChildren(host);
          // Resolve a clone so ccm can inject parent/config without mutating the snapshot.
          const [, component, config = {}] = structuredClone(slide.app);
          // Start through the registered factory so each app uses its own ccmjs version.
          const factory = await this.ccm.helper.solveDependency(["ccm.component", component, config], this);
          app = await factory.start({}, host);
          apps.set(index, app);
        }
      }
      ui.image.hidden = !slide.image;
      if (slide.image) { ui.image.src = mediaURL(slide.image); ui.image.alt = slide.title || `${this.labels.slide} ${index + 1}`; }
      else ui.image.removeAttribute("src");
      ui.embedded.hidden = !app;
      // Move the host, not its ShadowRoot; detached cached apps retain their inputs.
      ui.embedded.replaceChildren(...(app ? [app.host] : []));
      ui.notes.replaceChildren();
      if (slide.audio) {
        // Keep the player mounted between tracks: Safari grants playback per media element.
        if (!ui.audio.parentNode) ui.details.prepend(ui.audio, ui.audioHelp);
        ui.audio.defaultPlaybackRate = playbackRate;
        ui.audio.volume = volume;
        ui.audio.muted = muted;
        ui.audio.src = mediaURL(slide.audio);
        ui.audio.playbackRate = playbackRate;
      } else if (ui.audio.parentNode) {
        ui.audio.remove();
        ui.audioHelp.remove();
        ui.audio.removeAttribute("src");
        ui.audio.load();
      }
      if (slide.description) {
        const prose = node("div", "slidecast-description");
        prose.append(description(slide.description));
        ui.notes.append(prose);
      }
      if (this.comments && !slide.app) {
        const comment = node("section", "slidecast-comments", this.labels.commentsPlaceholder);
        comment.dataset.slide = String(slide.page || index + 1);
        comment.setAttribute("aria-label", this.labels.comments);
        ui.notes.append(comment);
      }
      this.state.index = index;
      ui.input.value = index + 1;
      ui.progress.textContent = `${this.labels.of} ${this.state.slides.length}` + (slide.page ? ` · ${this.labels.slide} ${slide.page}` : "");
      ui.input.title = `${this.labels.step} ${index + 1} ${ui.progress.textContent}`;
      fitToolbar();
      await this.emit("render");
      playAudio();
    };

    /**
     * Bridge the PDF viewer's independent lock: busy `goToPage()`/`setZoom()` calls are
     * ignored by the viewer, so awaiting their return alone would not ensure a render.
     * Wait for the tracked action, then invoke immediately without yielding between
     * checking idle and calling the method. Loop because a deferred resize can start
     * another viewer action while we wait. A prior failure must not block recovery.
     * During destruction skip new work; `show()` checks `closing` after each `await`.
     */
    const withIdleViewer = async action => {
      while (viewer?.gui?.busy && viewerAction) await viewerAction.catch(() => {});
      if (!closing) await action();
    };

    /**
     * Create one native player per session. `show()` sets its source and restores the
     * playback rate when loading a track. Silent steps leave the player detached.
     * @returns {HTMLAudioElement} Player shared by this session's audio steps.
     */
    const buildAudio = () => {
      const audio = node("audio");
      audio.controls = true;
      audio.preload = "metadata";
      audio.setAttribute("aria-label", this.labels.audio);
      audio.setAttribute("aria-keyshortcuts", "Plus - , .");
      audio.addEventListener("ratechange", () => rememberAudio(audio));
      audio.addEventListener("volumechange", () => rememberAudio(audio));
      prepareAutoplay(audio);
      return audio;
    };

    /**
     * Bind listeners once. Only an `ended` event from a track on the current non-app step can
     * advance; recheck after the delay in case of replay, seeking or navigation.
     * @param {HTMLAudioElement} audio Session player.
     */
    const prepareAutoplay = audio => {
      const isCurrent = () => ui?.audio === audio && audio.hasAttribute("src");
      const cancel = () => { if (isCurrent()) cancelAdvance(); };
      audio.addEventListener("play", cancel);
      audio.addEventListener("seeking", cancel);
      audio.addEventListener("ended", () => {
        if (!isCurrent() || !this.state || closing || !this.autoplay || !audio.ended) return;
        const { index, slides } = this.state;
        if (slides[index].app || index >= slides.length - 1) return;
        cancelAdvance();
        const advance = () => {
          advanceTimer = undefined;
          if (!isCurrent() || closing || !this.autoplay || this.state?.index !== index || !audio.ended) return;
          // An extension may still be finishing the render action for a very short audio.
          if (this.gui.busy) { advanceTimer = setTimeout(advance, 100); return; }
          this.goTo(index + 1).catch(() => {});
        };
        advanceTimer = setTimeout(advance, this.autoplayDelay);
      });
    };

    /**
     * Start/resume the current slide's audio after rendering or enabling autoplay.
     * App steps own their playback. Browser autoplay restrictions leave the native
     * controls usable, and disabling autoplay can pause a pending `play()` request.
     */
    const playAudio = () => {
      if (!this.autoplay || closing || !this.state || this.state.slides[this.state.index].app) return;
      const audio = ui.details.querySelector("audio");
      if (audio) void audio.play().catch(() => {});
    };

    /**
     * Parse descriptions in an inert template and return the cleaned fragment.
     * Unsupported elements are removed with their contents, not unwrapped. Attributes
     * are stripped before restoring safe anchor `href` values; relative links use `document.baseURI`.
     * Malformed link URLs reject the action rather than inserting unvalidated content.
     * @param {string} html Author-provided description.
     * @returns {DocumentFragment}
     */
    const description = html => {
      const template = document.createElement("template");
      template.innerHTML = html;
      const allowed = new Set(["H2", "H3", "H4", "P", "BR", "STRONG", "EM", "B", "I", "UL", "OL", "LI", "BLOCKQUOTE", "CODE", "PRE", "A"]);
      const clean = parent => {
        for (const child of [...parent.childNodes]) {
          if (child.nodeType === 3) continue;
          if (child.nodeType !== 1 || !allowed.has(child.tagName)) { child.remove(); continue; }
          const href = child.getAttribute("href");
          for (const attribute of [...child.attributes]) child.removeAttribute(attribute.name);
          if (child.tagName === "A" && href) {
            const url = new URL(href, document.baseURI);
            if (["http:", "https:", "mailto:"].includes(url.protocol)) { child.href = url.href; child.rel = "noopener noreferrer"; }
          }
          clean(child);
        }
      };
      clean(template.content);
      return template.content;
    };
  },
};

/**
 * JSON-compatible input entry. Supply exactly one of `page`, `image` or `app`.
 * `audio` and `description` are optional; app steps never advance automatically.
 * @typedef {Object} Slide
 * @property {number} [page] One-based page in the configured PDF.
 * @property {string} [image] Image URL instead of a PDF page.
 * @property {Array} [app] Unresolved `["ccm.start", componentURL, config]` dependency with optional `config`.
 * @property {string} [audio] Audio URL; rendered with native controls.
 * @property {string} [description] HTML prose filtered through an allowlist.
 * @property {string} [title] Alternative text for image slides.
 */

/**
 * Snapshot of the current sequence, independent of `config` and child-app state.
 * @typedef {Object} SlidecastState
 * @property {string} pdf Configured PDF URL (also retained for image-only sequences).
 * @property {number} index Zero-based current position in `slides`.
 * @property {Slide[]} slides Ordered PDF, image and app entries.
 */
