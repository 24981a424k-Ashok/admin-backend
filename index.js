const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');

// Load .env.local first (Vercel CLI local env), then .env as fallback
const envLocalPath = path.resolve(__dirname, '.env.local');
const envPath = path.resolve(__dirname, '.env');
if (fs.existsSync(envLocalPath)) {
    dotenv.config({ path: envLocalPath });
}
if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath });
}

const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

const {
    PYTHON_API_URL,
    getJwtSecret,
    authenticateAdmin,
    getPyHeaders,
    handleProxyError,
    ensureMongoConnected
} = require('./middleware/auth');

const Blueprint = require('./models/Blueprint');
const blueprintRoutes = require('./routes/blueprints');
const historyRoutes = require('./routes/history');
const internshipRoutes = require('./routes/internships');
const { startInternshipScheduler } = require('./services/internshipSync');

const app = express();
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || '';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';

// Initiate MongoDB connection on startup (also lazily awaited in blueprint routes)
ensureMongoConnected();

// --- MIDDLEWARE ---
const allowedOrigins = (process.env.CORS_ORIGINS || '')
    .split(',')
    .map(o => o.trim())
    .filter(Boolean);

app.use(cors({
    origin: allowedOrigins.length > 0 ? allowedOrigins : '*',
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
}));
app.use(express.json({ limit: '10mb' }));

// Tunnel bypass header for any localtunnel proxies
axios.defaults.headers.common['Bypass-Tunnel-Reminder'] = 'true';

// Request Logger
app.use((req, res, next) => {
    console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
    next();
});

const safeEqual = (a, b) => {
    const bufA = Buffer.from(String(a));
    const bufB = Buffer.from(String(b));
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
};

// --- HEALTH CHECK ---
app.get('/', async (req, res) => {
    const connected = await ensureMongoConnected();
    res.json({
        status: 'UniIntel Admin Relay Online',
        backend: PYTHON_API_URL,
        mongo: connected ? 'connected' : 'disconnected',
        node: 'Vercel-Express'
    });
});

// --- AUTH ROUTES (Public login, Authenticated logout) ---
app.post('/api/auth/login', async (req, res) => {
    const email = (req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');

    if (!email || !password) {
        return res.status(400).json({ status: 'error', error: 'Email and password are required' });
    }

    // 1. Primary auth: create a real AdminSession on the Python backend
    try {
        const pyRes = await axios.post(
            `${PYTHON_API_URL}/api/admin/login`,
            { email, password },
            { headers: { 'Content-Type': 'application/json' }, timeout: 15000 }
        );
        const pyToken = pyRes.data?.token;
        if (pyToken) {
            const token = jwt.sign(
                { email, role: pyRes.data?.role || 'admin', pyToken },
                getJwtSecret(),
                { expiresIn: '1h' } // Matches Python AdminSession 1-hour expiry
            );
            return res.json({ status: 'success', token, role: 'admin' });
        }
    } catch (err) {
        // If Python explicitly rejected credentials, fail immediately with 401
        if (err.response && (err.response.status === 401 || err.response.status === 403)) {
            return res.status(401).json({ status: 'error', error: 'Invalid credentials' });
        }
        console.warn('[Auth] Python login unavailable, trying local env fallback:', err.message);
    }

    // 2. Fallback: local ADMIN_EMAIL / ADMIN_PASSWORD (only if Python login is unreachable or unconfigured)
    const authorized = ADMIN_EMAIL
        .replace(/['"]/g, '')
        .split(',')
        .map(e => e.trim().toLowerCase())
        .filter(Boolean);
    const cleanPass = ADMIN_PASSWORD.replace(/['"]/g, '').trim();

    if (cleanPass && authorized.includes(email) && safeEqual(password, cleanPass)) {
        const pyToken = process.env.ADMIN_SECRET_TOKEN || '';
        const token = jwt.sign(
            { email, role: 'admin', pyToken },
            getJwtSecret(),
            { expiresIn: pyToken ? '7d' : '1h' }
        );
        return res.json({
            status: 'success',
            token,
            role: 'admin',
            warning: pyToken ? undefined : 'Authenticated locally; upstream Python session token unavailable.'
        });
    }

    return res.status(401).json({ status: 'error', error: 'Invalid credentials' });
});

app.post('/api/auth/logout', authenticateAdmin, async (req, res) => {
    try {
        if (req.user?.pyToken) {
            await axios.post(
                `${PYTHON_API_URL}/api/admin/logout`,
                {},
                { ...getPyHeaders(req), timeout: 8000 }
            );
        }
    } catch (err) {
        console.warn('[Auth] Upstream logout warning:', err.message);
    }
    res.json({ status: 'success' });
});

// ============================================================
// ARTICLES — Full CRUD Relay
// ============================================================
app.get('/api/articles', authenticateAdmin, async (req, res) => {
    try {
        const { category } = req.query;
        let url = `${PYTHON_API_URL}/api/admin/articles`;
        if (category && category !== 'All') {
            url += `?category=${encodeURIComponent(category)}`;
        }
        const r = await axios.get(url, { ...getPyHeaders(req), timeout: 15000 });
        res.json(r.data);
    } catch (err) {
        handleProxyError(res, err, 'Failed to fetch articles');
    }
});

app.post('/api/articles', authenticateAdmin, async (req, res) => {
    try {
        const payload = {
            ...(req.body || {}),
            country: (req.body?.country || '').trim() || 'Global'
        };
        const r = await axios.post(`${PYTHON_API_URL}/api/admin/articles`, payload, { ...getPyHeaders(req), timeout: 15000 });
        res.json(r.data);
    } catch (err) {
        handleProxyError(res, err, 'Failed to create article');
    }
});

app.put('/api/articles/:id', authenticateAdmin, async (req, res) => {
    try {
        const r = await axios.put(`${PYTHON_API_URL}/api/admin/articles/${encodeURIComponent(req.params.id)}`, req.body, { ...getPyHeaders(req), timeout: 15000 });
        res.json(r.data);
    } catch (err) {
        handleProxyError(res, err, 'Failed to update article');
    }
});

app.delete('/api/articles/:id', authenticateAdmin, async (req, res) => {
    try {
        const r = await axios.delete(`${PYTHON_API_URL}/api/admin/articles/${encodeURIComponent(req.params.id)}`, { ...getPyHeaders(req), timeout: 15000 });
        res.json(r.data);
    } catch (err) {
        handleProxyError(res, err, 'Failed to delete article');
    }
});

// ============================================================
// ADS — Full CRUD Relay
// ============================================================
app.get('/api/ads', authenticateAdmin, async (req, res) => {
    try {
        const r = await axios.get(`${PYTHON_API_URL}/api/admin/ads`, { ...getPyHeaders(req), timeout: 15000 });
        res.json(r.data);
    } catch (err) {
        handleProxyError(res, err, 'Failed to fetch ads');
    }
});

app.post('/api/ads', authenticateAdmin, async (req, res) => {
    try {
        const r = await axios.post(`${PYTHON_API_URL}/api/admin/ads`, req.body, { ...getPyHeaders(req), timeout: 15000 });
        res.json(r.data);
    } catch (err) {
        handleProxyError(res, err, 'Failed to create ad');
    }
});

app.put('/api/ads/:id', authenticateAdmin, async (req, res) => {
    try {
        const r = await axios.put(`${PYTHON_API_URL}/api/admin/ads/${encodeURIComponent(req.params.id)}`, req.body, { ...getPyHeaders(req), timeout: 15000 });
        res.json(r.data);
    } catch (err) {
        handleProxyError(res, err, 'Failed to update ad');
    }
});

app.delete('/api/ads/:id', authenticateAdmin, async (req, res) => {
    try {
        const r = await axios.delete(`${PYTHON_API_URL}/api/admin/ads/${encodeURIComponent(req.params.id)}`, { ...getPyHeaders(req), timeout: 15000 });
        res.json(r.data);
    } catch (err) {
        handleProxyError(res, err, 'Failed to delete ad');
    }
});

// ============================================================
// NEWSPAPERS — Full CRUD Relay
// ============================================================
app.get('/api/newspapers', authenticateAdmin, async (req, res) => {
    try {
        const r = await axios.get(`${PYTHON_API_URL}/api/admin/newspapers`, { ...getPyHeaders(req), timeout: 15000 });
        res.json(r.data);
    } catch (err) {
        handleProxyError(res, err, 'Failed to fetch newspapers');
    }
});

app.post('/api/newspapers', authenticateAdmin, async (req, res) => {
    try {
        const r = await axios.post(`${PYTHON_API_URL}/api/admin/newspapers`, req.body, { ...getPyHeaders(req), timeout: 15000 });
        res.json(r.data);
    } catch (err) {
        handleProxyError(res, err, 'Failed to create newspaper');
    }
});

app.put('/api/newspapers/:id', authenticateAdmin, async (req, res) => {
    try {
        const r = await axios.put(`${PYTHON_API_URL}/api/admin/newspapers/${encodeURIComponent(req.params.id)}`, req.body, { ...getPyHeaders(req), timeout: 15000 });
        res.json(r.data);
    } catch (err) {
        handleProxyError(res, err, 'Failed to update newspaper');
    }
});

app.delete('/api/newspapers/:id', authenticateAdmin, async (req, res) => {
    try {
        const r = await axios.delete(`${PYTHON_API_URL}/api/admin/newspapers/${encodeURIComponent(req.params.id)}`, { ...getPyHeaders(req), timeout: 15000 });
        res.json(r.data);
    } catch (err) {
        handleProxyError(res, err, 'Failed to delete newspaper');
    }
});

// ============================================================
// PIPELINE CONTROL
// ============================================================
app.post('/api/pipeline/trigger-ingest', authenticateAdmin, async (req, res) => {
    try {
        const r = await axios.post(`${PYTHON_API_URL}/api/admin/trigger-ingest`, {}, { ...getPyHeaders(req), timeout: 30000 });
        res.json(r.data);
    } catch (err) {
        handleProxyError(res, err, 'Ingest trigger failed');
    }
});

app.post('/api/pipeline/refresh-digest', authenticateAdmin, async (req, res) => {
    try {
        const r = await axios.post(`${PYTHON_API_URL}/api/admin/refresh-digest`, {}, { ...getPyHeaders(req), timeout: 30000 });
        res.json(r.data);
    } catch (err) {
        handleProxyError(res, err, 'Refresh failed');
    }
});

app.post('/api/pipeline/clear-cache', authenticateAdmin, async (req, res) => {
    try {
        const r = await axios.post(`${PYTHON_API_URL}/api/admin/clear-cache`, {}, { ...getPyHeaders(req), timeout: 15000 });
        res.json(r.data);
    } catch (err) {
        handleProxyError(res, err, 'Cache clear failed');
    }
});

app.get('/api/pipeline/keypool-status', authenticateAdmin, async (req, res) => {
    try {
        const r = await axios.get(`${PYTHON_API_URL}/api/admin/keypool-status`, { ...getPyHeaders(req), timeout: 10000 });
        res.json(r.data);
    } catch (err) {
        handleProxyError(res, err, 'Key pool status unavailable');
    }
});

app.get('/api/pipeline/health', async (req, res) => {
    try {
        const r = await axios.get(`${PYTHON_API_URL}/api/v2/system/health`, { timeout: 10000 });
        res.json(r.data);
    } catch (err) {
        handleProxyError(res, err, 'Backend unreachable');
    }
});

// ============================================================
// SYSTEM CONFIG + SYNC + STATS
// ============================================================
app.get('/api/config', authenticateAdmin, async (req, res) => {
    try {
        const r = await axios.get(`${PYTHON_API_URL}/api/admin/config`, { ...getPyHeaders(req), timeout: 10000 });
        const data = r.data && typeof r.data === 'object' ? r.data : {};
        const arr = Object.entries(data).map(([config_key, config_value]) => ({ config_key, config_value }));
        res.json(arr);
    } catch (err) {
        handleProxyError(res, err, 'Config unavailable');
    }
});

app.post('/api/config', authenticateAdmin, async (req, res) => {
    try {
        const { config_key, config_value } = req.body || {};
        if (!config_key) {
            return res.status(400).json({ error: 'config_key is required' });
        }
        const r = await axios.post(`${PYTHON_API_URL}/api/admin/config`, { [config_key]: String(config_value ?? '') }, { ...getPyHeaders(req), timeout: 10000 });
        res.json(r.data);
    } catch (err) {
        handleProxyError(res, err, 'Config update failed');
    }
});

app.post('/api/sync-intelligence', authenticateAdmin, async (req, res) => {
    try {
        const r = await axios.post(`${PYTHON_API_URL}/api/admin/refresh-digest`, {}, { ...getPyHeaders(req), timeout: 30000 });
        res.json(r.data);
    } catch (err) {
        handleProxyError(res, err, 'Sync failed');
    }
});

// Aggregated stats endpoint for DashboardHome (combines Python stats + ads + newspapers + MongoDB blueprints)
app.get('/api/stats', authenticateAdmin, async (req, res) => {
    const headers = { ...getPyHeaders(req), timeout: 10000 };
    const [statsRes, adsRes, papersRes, mongoReady] = await Promise.allSettled([
        axios.get(`${PYTHON_API_URL}/api/admin/stats`, headers),
        axios.get(`${PYTHON_API_URL}/api/admin/ads`, headers),
        axios.get(`${PYTHON_API_URL}/api/admin/newspapers`, headers),
        ensureMongoConnected()
    ]);

    if (statsRes.status === 'rejected') {
        return handleProxyError(res, statsRes.reason, 'Stats unavailable');
    }

    const base = statsRes.value.data || {};
    const counts = { ...(base.counts || {}) };

    if (adsRes.status === 'fulfilled' && Array.isArray(adsRes.value.data)) {
        counts.advertisements = adsRes.value.data.length;
    }
    if (papersRes.status === 'fulfilled' && Array.isArray(papersRes.value.data)) {
        counts.newspapers = papersRes.value.data.length;
    }
    if (mongoReady.status === 'fulfilled' && mongoReady.value) {
        try {
            counts.blueprints = await Blueprint.countDocuments();
        } catch (err) {
            console.warn('[Stats] Blueprint count failed:', err.message);
        }
    }

    res.json({
        ...base,
        counts
    });
});

// ============================================================
// BLUEPRINTS (MongoDB) + INTERNSHIP AUTO-POSTER (MongoDB) + HISTORY (Python Relay)
// ============================================================
app.use('/api/blueprints', blueprintRoutes);
app.use('/api/history', historyRoutes);
app.use('/api/internships', internshipRoutes);

const PORT = process.env.PORT || 5000;
if (require.main === module) {
    startInternshipScheduler();
    app.listen(PORT, () => console.log(`UniIntel Admin Relay on port ${PORT} -> ${PYTHON_API_URL}`));
}

module.exports = app;
