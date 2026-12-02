# Changelog

## 1.3.2

### Added

- Releases now include the readable `ccm.slidecast-1.3.2.mjs` alongside the
  minified module and its source map. Both modules load resources from the same
  versioned CDN paths.

### Changed

- The Autoplay switch displays its `A` shortcut in every toolbar layout,
  including the icon view. Its tooltip also names the shortcut.

## 1.3.1

### Migration notes

- If your page references the framework bundled with Slidecast, update the script
  path to `libs/framework/ccm-29.1.0.min.js`. For CDN embeds, use the matching
  URLs and integrity hashes in the [CDN example](README.md#cdn).
- If your CSS targets `.slidecast-toolbar`, those rules apply to the standalone
  toolbar on image and app steps. To style the toolbar on PDF slides, set
  `viewer.ignore.pdfToolbarCSS` to a `ccm.load` dependency for your stylesheet.

### Changed

- The ccmjs layout uses the tile logo in the toolbar and as the demo favicon.
- PDF slides now share one toolbar for the slide overview, step navigation, zoom,
  download and Autoplay. Image slides and embedded apps show just step navigation
  and Autoplay. As space narrows, the toolbar reduces spacing, then switches to
  icons and groups additional PDF actions under **More PDF tools**.
- English and German Slidecast labels are available in `resources/content.mjs`.
  English is the default. Select `#labels.de` for German or use `labels` to
  override individual strings. The PDF viewer has its own `viewer.labels` setting.
- Slidecast now bundles ccmjs 29.1.0 and PDF Viewer 2.0.0, each in readable
  and minified form.

## 1.3.0

### Added

- PDF Viewer 1.1.0 adds a slide overview with clickable thumbnails. Use
  `viewer.thumbnails` to enable it and `viewer.thumbnailsOpen` to open it on
  startup. Selecting a thumbnail also updates the step, audio and description.
  The overview includes only PDF pages used in the slidecast.

## 1.2.0

### Added

- Learners can toggle Autoplay using the checkbox or the `A` key.
  `autoplay` in the configuration sets the initial choice.
- Audio volume and mute settings carry over between slides and across restarts
  of the same instance.

### Changed

- The native audio player shows playback speed. The separate speed readout
  beneath it was removed.

## 1.1.0

### Added

- Enter a step number and press Enter to jump directly to a PDF page, image
  slide or embedded app in the sequence.
- Use `+` and `-` to adjust playback speed in steps of 0.25×. Use `,` to seek
  back ten seconds and `.` to seek forward ten seconds. Playback speed carries
  over to the next slide.

## 1.0.0

### Added

- Initial release with one slide per PDF page or a custom sequence of PDF pages,
  images and embedded ccmjs apps. Slides support optional audio, HTML
  descriptions and a comment placeholder.
- Navigate with the arrow keys or follow internal PDF links. With autoplay
  enabled, the slidecast advances after a narrated slide finishes playing and
  the configured `autoplayDelay` has elapsed.
