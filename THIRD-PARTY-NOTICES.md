# Third-party notices

SparkForge bundles the following components in `static/vendor/` so that it works offline. Each keeps its own license;
the license files are included next to the component.

| Component | Version | License | Files |
|---|---|---|---|
| [CodeMirror 5](https://codemirror.net/5/) | 5.65.21 | MIT | `static/vendor/codemirror/` (`LICENSE`) |
| [marked](https://marked.js.org/) | 12.0.2 | MIT | `static/vendor/marked.min.js` (`marked.LICENSE.md`) |
| [DOMPurify](https://github.com/cure53/DOMPurify) | 3.5.1 | MPL-2.0 or Apache-2.0 | `static/vendor/purify.min.js` (`dompurify.LICENSE`) |
| [Manrope](https://github.com/sharanda/manrope) font (via Fontsource) | 5.3.2 | SIL Open Font License 1.1 | `static/vendor/fonts/manrope-*` (`Manrope-OFL.txt`) |
| [DM Mono](https://github.com/googlefonts/dm-mono) font (via Fontsource) | 5.3.1 | SIL Open Font License 1.1 | `static/vendor/fonts/dm-mono-*` (`DMMono-OFL.txt`) |

Installed at runtime (not redistributed in this repository):

| Component | License | How |
|---|---|---|
| Apache Spark / PySpark | Apache-2.0 | `pip install` from `requirements.txt` |
| Delta Lake (`delta-spark` and its jars) | Apache-2.0 | `pip install`; jars downloaded from Maven Central on first start |
| Flask | BSD-3-Clause | `pip install` |
| Local AI models (optional) | per model | downloaded by Ollama / LM Studio at the user's request |

`lib/sparkforge-winfs.jar` is built from this repository's own source in `lib/winfs-src/` (Apache-2.0) and compiled
against the Apache Hadoop client API.
