import 'dotenv/config';
import express, { Request, Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { createLocalRunner } from './ai-fallback.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const localRunner = createLocalRunner();

app.use(express.json({ limit: '10mb' }));

// Health check endpoint
app.get('/api/health', (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    service: 'SK AI Studio API',
    hasGeminiKey: Boolean(process.env.GEMINI_API_KEY), // legacy field only; never used
    provider: 'ollama',
    geminiEnabled: false,
    localModel: localRunner.model,
    localModelConfigured: localRunner.configured,
    time: new Date().toISOString(),
  });
});

// Legacy route retained for the existing frontend; execution is local-only.
app.post('/api/gemini/run-prompt', async (req: Request, res: Response) => {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.on('close', onClose);
  try {
    const result = await localRunner.run(req.body, controller.signal);
    if (!controller.signal.aborted && !res.destroyed) {
      res.status(result.status).json(result.body);
    }
  } finally {
    res.off('close', onClose);
  }
});

// Start dev or production server
async function startServer() {
  const isProduction = process.env.NODE_ENV === 'production';

  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });

    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.resolve(distPath, 'index.html'));
    });
  }

  app.listen(PORT, HOST, () => {
    console.log(`[SK AI Studio] Server running on http://${HOST}:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('[SK AI Studio] Failed to start server:', err);
  process.exit(1);
});
