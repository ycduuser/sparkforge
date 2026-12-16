# Local AI assistant

SparkForge's AI features run a language model **on your own computer**. Your code, data and errors are sent only to a
model server on `127.0.0.1`, never to the internet, unless you deliberately point SparkForge at another machine.

The AI is optional: every other feature works without it.

## Contents

- [Quick setup with Ollama](#quick-setup-with-ollama)
- [Choosing a model](#choosing-a-model)
- [Plugging in a model: the settings explained](#plugging-in-a-model-the-settings-explained)
- [Using LM Studio or another model server](#using-lm-studio-or-another-model-server)
- [Using any other model](#using-any-other-model)
- [Running the model on another computer](#running-the-model-on-another-computer)
- [Using the AI features](#using-the-ai-features)
- [Performance tips](#performance-tips)
- [Troubleshooting](#troubleshooting)

## Quick setup with Ollama

[Ollama](https://ollama.com) is a free app that downloads and runs open models. It's the easiest option and the default.

1. **Install Ollama.**
   - Windows: run the installer from <https://ollama.com/download/windows> (or `winget install -e --id Ollama.Ollama`).
   - macOS: download from <https://ollama.com/download/mac>, move it to *Applications*, open it once.
   - Linux: `curl -fsSL https://ollama.com/install.sh | sh`

   Ollama keeps running in the background (a llama icon in the tray or menu bar). Check with `ollama --version`.
2. **Open SparkForge** and click **AI** in the left rail. It shows **MODEL MISSING** for `qwen2.5-coder:1.5b`.
3. Click **⤓ Download qwen2.5-coder:1.5b** (about 1 GB, one time). When the panel shows **READY**, you're done.

Prefer the terminal? `ollama pull qwen2.5-coder:1.5b` does the same, then press **↻ Test again** in the AI panel.

## Choosing a model

Bigger models write better code but need more memory and answer more slowly. Remember that Spark also uses memory
while it runs (2 GB by default).

| Your computer | Model | Download | Notes |
|---|---|---|---|
| 8 GB RAM | **`qwen2.5-coder:1.5b`** (default) | ≈1 GB | Quick, fine for everyday snippets, explanations and simple fixes |
| 16 GB RAM | **`qwen2.5-coder:7b`** | ≈4.7 GB | Recommended if you have the memory: much better code and fixes |
| 32 GB RAM, or a GPU with 12 GB+ | `qwen2.5-coder:14b` | ≈9 GB | Best quality of the three |

These three are **Apache-2.0** licensed: free for personal, classroom and work use.

Models have their own licenses, so check the license on a model's page before using it at work. One example: the
**3B** size of Qwen2.5-Coder is under the *Qwen Research* license rather than Apache-2.0, which is why SparkForge
doesn't suggest it.

Switch models at any time: AI panel → **⚙** → *Model* → pick from the list → **Save & test**. To download another
Ollama model, run `ollama pull <name>` and it appears in the list.

## Plugging in a model: the settings explained

Open the **AI** panel and click **⚙**.

| Setting | What to enter |
|---|---|
| **Model server** | **Ollama**, or **OpenAI-compatible** for LM Studio, llama.cpp, vLLM, Jan and similar servers |
| **Server URL** | Ollama: `http://127.0.0.1:11434`. OpenAI-compatible servers: the base URL **including `/v1`**, e.g. `http://127.0.0.1:1234/v1` |
| **Model** | The model's name exactly as the server knows it. The field suggests every model the server reports |
| **Creativity (temperature)** | `0.2` (default) keeps code focused and predictable. Higher values give more varied answers |
| **Context window (tokens)** | How much text the model sees at once (your code, errors, table schemas). `8192` is a good default. Raise it for big notebooks if your model and RAM allow |
| **API key** | Leave empty for local servers. Only needed if your server requires one |

Press **Save & test**. **READY** means SparkForge reached the server and the model exists. Settings are saved in
`ai_config.json` in the SparkForge folder, which is never committed to Git.

## Using LM Studio or another model server

Any server that speaks the **OpenAI chat-completions API** works.

### LM Studio (graphical app)

1. Install LM Studio from <https://lmstudio.ai>.
2. In LM Studio, search for a model (for example *Qwen2.5 Coder 7B Instruct*) and download it.
3. Open the **Developer** tab, load the model, and switch **Start server** on. It listens on port **1234**.
4. In SparkForge: **⚙** → *Model server*: **OpenAI-compatible**, *Server URL*: `http://127.0.0.1:1234/v1`,
   *Model*: the model identifier LM Studio shows (the list fills in after you save once) → **Save & test**.

### Other servers

| Server | Start it | Server URL in SparkForge |
|---|---|---|
| llama.cpp | `llama-server -m your-model.gguf --port 8080` | `http://127.0.0.1:8080/v1` |
| Jan | Settings → Local API Server → Start | `http://127.0.0.1:1337/v1` |
| vLLM | `vllm serve <model>` | `http://127.0.0.1:8000/v1` |
| Ollama's OpenAI mode | (Ollama running) | `http://127.0.0.1:11434/v1` (or just choose *Ollama*) |

## Using any other model

SparkForge isn't tied to Qwen. Any chat model your server can run will work. Models trained for code give the best
results for prompt-to-code and Fix with AI.

- **From the Ollama library** (<https://ollama.com/library>): `ollama pull <name>`, then pick it in ⚙.
- **Your own GGUF file** (for example from Hugging Face): create a file named `Modelfile` containing
  `FROM ./your-model.gguf`, run `ollama create my-model -f Modelfile`, then choose `my-model` in ⚙.
  Or load the GGUF in LM Studio.

Very small models (under ~1B parameters) often ignore instructions; 1.5B and up work much better.

## Running the model on another computer

If a stronger PC on your network has a GPU, it can run the model for everyone:

1. On that PC, let Ollama accept network connections: set the environment variable `OLLAMA_HOST=0.0.0.0` and restart Ollama.
2. In SparkForge: **⚙** → *Server URL*: `http://<that-pc's-IP>:11434` → **Save & test**.

Your code and error messages then travel over your network to that PC. Only do this on a network you trust.

## Using the AI features

### Prompt to code

1. Add an empty cell (**＋ Code** or **＋ SQL**).
2. Press **Ctrl+I** (or **✦ AI → Generate code from a prompt**) and describe what you want, e.g.
   *read data/enrollments.csv and show total enrollments per city, highest first*.
3. Review the code, then **Insert** or **Insert & run**.

On a cell that already has code, **Ctrl+I** edits it ("also filter out Mumbai"). You get a **diff** and choose
**Apply** or **Apply & run**. **Ctrl+Z** in the editor undoes an applied change.

The model is given your DataFrames and their columns, your tables and views, the files in `data/` and your earlier cells,
so it can use your real names instead of guessing.

### Debugger and Fix with AI

- When a cell fails, the failing line is highlighted (calls that led to it in amber) and the error box shows
  **Debugger: failed at line N** with the call stack and the value of every variable at that moment. This works without AI.
- **✦ Fix with AI** sends the code, the error and those variables to the model and returns the cause plus a corrected
  cell as a diff to apply.
- **✦ Explain the error** explains it in plain words without changing your code.

### More

- **✦ AI** menu on a cell: *Explain this code*, *Find bugs & review*, *Optimize for Spark*, *Add comments*.
- **AI panel → Chat:** ask anything. Code in answers has **Insert as new cell** and **Copy** buttons. Tick
  *include selected cell* to ask about the cell you're on.

Small local models are fast and private, but they make mistakes. Always read the diff before applying it.

## Performance tips

- **First answer is slow, later ones fast:** Ollama loads the model into memory on first use and keeps it there for a few minutes.
- **GPU:** Ollama uses an NVIDIA or AMD GPU, or Apple Silicon, automatically when one is available. That's much faster than CPU.
- **Memory pressure on 8 GB:** use the 1.5B model, keep Spark's driver memory at 2 GB (**Compute**), and close other
  heavy apps. If the computer starts swapping, everything slows down.
- **Long notebooks:** if answers ignore earlier cells, raise *Context window* (e.g. 16384) if your RAM allows.

## Troubleshooting

| Message or symptom | Fix |
|---|---|
| **NOT CONNECTED** / *Cannot reach Ollama* | Start Ollama (open the app, or run `ollama serve`), then **↻ Test again** |
| **MODEL MISSING** | Click **⤓ Download**, or run `ollama pull <model>`. For other servers, load the model there |
| Download stops or fails | Check your internet connection and free disk space; click Download again (it resumes) |
| OpenAI-compatible server: 404 errors | Make sure the URL ends with `/v1` and the model name matches what the server lists |
| Answers are very slow | Use a smaller model, close heavy apps, or use a GPU (see above) |
| Answers are wrong or ignore the request | Try the 7B model, or rephrase with concrete names (tables, columns) |
| Port 11434 already in use | Another Ollama is running already. Just use it |

---

<p align="center"><a href="https://www.cloudanddatauniverse.com"><img src="images/cdu-logo.png" width="28" alt="CloudAndDataUniverse logo" align="absmiddle"></a>&nbsp;<sub>SparkForge is an initiative by <a href="https://www.cloudanddatauniverse.com"><b>CloudAndDataUniverse</b></a> · <a href="../README.md">Back to README</a></sub></p>
