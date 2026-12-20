import path from 'path';
import fs from 'fs';
import express, {
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import cookieParser from 'cookie-parser';
import { PORT } from './env';
import { supabase } from './supabase';
import { asyncHandler, mountProtectedApi } from './middleware';
import authRouter from './auth';
import jobsRouter from './jobs';
import uploadsRouter from './uploads';
import applicationsRouter from './applications';
import analyzeRouter from './analyze';
import resumeRouter from './resume';

const app = express();
app.disable('x-powered-by');

app.use(cookieParser());
app.use(express.json({ limit: '1mb' }));

// API responses are dynamic per request. Without explicit cache directives
// browsers may satisfy repeated GETs (e.g. the 2.5s polling of
// /api/applications?...) from their HTTP cache and show stale rows.
// Force no-store for everything under /api.
app.use('/api', (_req: Request, res: Response, next: NextFunction) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// --- health check (open) ---
app.get(
  '/api/health',
  asyncHandler(async (_req, res) => {
    const { error } = await supabase.from('hr_users').select('id').limit(1);
    if (error) {
      console.error('health check failed:', error.message);
      res.status(503).json({ status: 'error' });
      return;
    }
    res.status(200).json({ status: 'ok' });
  })
);

// --- auth router: /api/auth/login is open, /api/auth/* handled internally ---
app.use('/api/auth', authRouter);

// --- protect every other /api/* route ---
mountProtectedApi(app);

// --- protected routers ---
app.use('/api/jobs', jobsRouter); // GET/POST /api/jobs, GET/PATCH/DELETE /api/jobs/:id
app.use('/api/jobs', uploadsRouter); // POST /api/jobs/:jobId/resumes
app.use('/api/applications', applicationsRouter); // list/detail/patch/status
app.use('/api/applications', resumeRouter); // GET /api/applications/:id/resume
app.use('/api', analyzeRouter); // analyze + reanalyze + DELETE application

// Unknown API routes get the JSON envelope too.
app.use('/api', (_req: Request, res: Response) => {
  res.status(404).json({ error: 'Not found' });
});

// --- Angular SPA static hosting ---
const frontendDist =
  process.env.FRONTEND_DIST_PATH ||
  path.join(__dirname, '../../../frontend/dist/frontend/browser');
const indexHtml = path.join(frontendDist, 'index.html');

app.use(express.static(frontendDist));

// Catch-all GET (non-/api): serve the SPA if built, else a plain 200.
app.use((req: Request, res: Response, next: NextFunction) => {
  if (req.method !== 'GET' || req.path.startsWith('/api/')) return next();
  if (fs.existsSync(indexHtml)) {
    res.sendFile(indexHtml);
    return;
  }
  res.status(200).send('API running');
});

// --- error handler: JSON { error } envelope, never a stack trace ---
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (
    typeof err === 'object' &&
    err !== null &&
    'type' in err &&
    (err as { type?: string }).type === 'entity.parse.failed'
  ) {
    res.status(400).json({ error: 'Invalid JSON body' });
    return;
  }
  console.error('unhandled error:', err);
  if (!res.headersSent) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.listen(PORT, () => {
  console.log(`Resume screener API listening on port ${PORT}`);
  console.log(`Serving SPA from: ${frontendDist}`);
});
