const express = require("express");
const uuid = require("uuid");
const dotenv = require("dotenv");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { runZoomBot } = require("../bot/zoom_bot");

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;
const DEBUG = process.env.DEBUG || false;

app.use(express.static(path.join(__dirname, "../public")));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Create transcripts directory if it doesn't exist
const transcriptsDir = path.join(__dirname, "..", "transcripts");
if (!fs.existsSync(transcriptsDir)) {
  fs.mkdirSync(transcriptsDir);
}

// In-memory record of every bot launched by this server process.
// Lost on restart -- swap for a real store if runs need to outlive the process.
const bots = new Map();

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function trackBot(botId, meetingUrl) {
  bots.set(botId, {
    botId,
    status: "running",
    meetingUrl,
    startedAt: new Date().toISOString(),
    endedAt: null,
    error: null,
  });
}

function finishBot(botId, error) {
  const bot = bots.get(botId);
  if (!bot) return;
  bot.status = error ? "failed" : "finished";
  bot.endedAt = new Date().toISOString();
  bot.error = error || null;
  console.log(`[bot:${botId}] status \u2192 ${bot.status}`);
}

app.post("/api/invite_bot", (req, res) => {
  const { meetingUrl } = req.body;
  if (!meetingUrl) {
    return res.status(400).json({ error: "Missing meetingUrl query param" });
  }

  // Basic Zoom URL validation (https://zoom.us/..., https://*.zoom.com/... etc.)
  const zoomRegex = /zoom\.(us|com)\/(?:j|s|wc\/join)\/(\d+)/i;
  if (!zoomRegex.test(meetingUrl)) {
    return res.status(400).json({ error: "Invalid Zoom meeting URL" });
  }

  const botId = uuid.v4();
  trackBot(botId, meetingUrl);

  if (DEBUG === "true") {
    runZoomBot(meetingUrl, path.join(transcriptsDir, `${botId}.jsonl`), false)
      .then(({ error }) => finishBot(botId, error))
      .catch((err) => {
        console.error(`[bot:${botId}] failed:`, err);
        finishBot(botId, err.message || String(err));
      });
  } else {
    // launch docker container if not in debug mode
    const botProcess = spawn("docker", [
      "run",
      "--rm",
      "--name",
      `zoom-bot-${botId}`,
      "-v", // mount the transcripts directory
      `${transcriptsDir}:/app/transcripts`,
      "zoom-bot",
      meetingUrl,
      botId,
    ]);

    // Keep the tail of stderr so a failure can report why, not just a code
    let stderrTail = "";

    botProcess.stdout.on("data", (data) => {
      console.log(`[bot:${botId}] stdout: ${data}`);
    });

    botProcess.stderr.on("data", (data) => {
      console.error(`[bot:${botId}] stderr: ${data}`);
      stderrTail = (stderrTail + data).slice(-2000);
    });

    // Fires when docker itself can't be spawned (not installed, not on PATH)
    botProcess.on("error", (err) => {
      console.error(`[bot:${botId}] failed to spawn docker:`, err);
      finishBot(botId, `Failed to start bot container: ${err.message}`);
    });

    botProcess.on("close", (code) => {
      console.log(`[bot:${botId}] process exited with code ${code}`);
      if (code === 0) {
        finishBot(botId);
      } else {
        finishBot(
          botId,
          stderrTail.trim() || `Bot container exited with code ${code}`
        );
      }
    });
  }

  res.json({ status: "bot_invited", botId });
});

app.get("/api/bot/:botId", (req, res) => {
  const bot = bots.get(req.params.botId);
  if (!bot) {
    return res.status(404).json({ error: "Unknown botId" });
  }
  res.json(bot);
});

app.get("/api/transcript/:botId", (req, res) => {
  const { botId } = req.params;
  if (!UUID_RE.test(botId)) {
    return res.status(400).json({ error: "Invalid botId" });
  }
  const transcriptPath = path.join(transcriptsDir, `${botId}.jsonl`);

  if (!fs.existsSync(transcriptPath)) {
    return res.json([]);
  }

  try {
    // process transcript before sending it to the frontend
    const fileContent = fs.readFileSync(transcriptPath, "utf-8");
    const lines = fileContent.trim().split("\n");
    const rawTranscript = lines.map((line) => JSON.parse(line));

    const processedTranscript = [];
    let lastSpeaker = null;
    let lastTimestamp = 0;

    for (const chunk of rawTranscript) {
      if (lastSpeaker === chunk.speaker && chunk.time - lastTimestamp < 2) {
        const lastEntry = processedTranscript[processedTranscript.length - 1];
        lastEntry.text += ` ${chunk.text}`;
        lastEntry.time = chunk.time; // Update timestamp to the latest
      } else {
        // Push a new entry
        processedTranscript.push({ ...chunk });
      }
      lastSpeaker = chunk.speaker;
      lastTimestamp = chunk.time;
    }

    res.json(processedTranscript);
  } catch (err) {
    console.error(`[api] error reading transcript for bot ${botId}:`, err);
    res.status(500).json({ error: "Failed to read transcript file" });
  }
});

app.listen(PORT, () => {
  console.log(`Express server listening on http://localhost:${PORT}`);
});
