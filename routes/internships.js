const express = require('express');
const crypto = require('crypto');
const mongoose = require('mongoose');
const router = express.Router();

const InternshipSource = require('../models/InternshipSource');
const InternshipJob = require('../models/InternshipJob');
const InternshipSettings = require('../models/InternshipSettings');
const { authenticateAdmin, ensureMongoConnected } = require('../middleware/auth');
const {
    ensureDefaults,
    fetchSourceJobs,
    runInternshipSync,
    postQueuedJobs
} = require('../services/internshipSync');

const safeEqual = (a, b) => {
    const ba = Buffer.from(String(a || ''));
    const bb = Buffer.from(String(b || ''));
    if (ba.length !== bb.length || ba.length === 0) return false;
    return crypto.timingSafeEqual(ba, bb);
};

// Cron endpoint: protected strictly by CRON_SECRET (fail closed if unset)
router.post('/cron-sync', async (req, res) => {
    const expected = (process.env.CRON_SECRET || '').trim();
    if (!expected) {
        return res.status(503).json({ error: 'CRON_SECRET is not configured on this server.' });
    }
    const headerSecret = req.headers['x-cron-secret']
        || (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7).trim() : '');

    if (!safeEqual(headerSecret, expected)) {
        return res.status(401).json({ error: 'Invalid cron secret' });
    }

    try {
        const result = await runInternshipSync({ forcePost: false });
        return res.json(result);
    } catch (err) {
        return res.status(500).json({ error: 'Cron sync failed', details: err.message });
    }
});

// Support GET for free cron services (e.g., cron-job.org / Vercel Schedules) that issue GET requests
router.get('/cron-sync', async (req, res) => {
    const expected = (process.env.CRON_SECRET || '').trim();
    if (!expected) {
        return res.status(503).json({ error: 'CRON_SECRET is not configured on this server.' });
    }
    const headerSecret = req.headers['x-cron-secret']
        || (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7).trim() : '');
    const querySecret = typeof req.query?.secret === 'string' ? req.query.secret : '';

    if (!safeEqual(headerSecret || querySecret, expected)) {
        return res.status(401).json({ error: 'Invalid cron secret' });
    }

    try {
        const result = await runInternshipSync({ forcePost: false });
        return res.json(result);
    } catch (err) {
        return res.status(500).json({ error: 'Cron sync failed', details: err.message });
    }
});

// All dashboard endpoints below require admin JWT
router.use(authenticateAdmin);

router.get('/overview', async (req, res) => {
    try {
        const connected = await ensureMongoConnected();
        if (!connected) {
            return res.status(503).json({ error: 'MongoDB is not connected.' });
        }
        const settings = await ensureDefaults();
        const [
            total, queued, posted, failed, skipped,
            indiaCount, globalCount, sourcesActive, sourcesTotal
        ] = await Promise.all([
            InternshipJob.countDocuments(),
            InternshipJob.countDocuments({ status: 'queued' }),
            InternshipJob.countDocuments({ status: 'posted' }),
            InternshipJob.countDocuments({ status: 'failed' }),
            InternshipJob.countDocuments({ status: 'skipped' }),
            InternshipJob.countDocuments({ isIndia: true }),
            InternshipJob.countDocuments({ isIndia: false }),
            InternshipSource.countDocuments({ enabled: true }),
            InternshipSource.countDocuments()
        ]);

        const sources = await InternshipSource.find().sort({ enabled: -1, region: 1, label: 1 }).lean();

        res.json({
            settings,
            counts: {
                total,
                queued,
                posted,
                failed,
                skipped,
                india: indiaCount,
                global: globalCount,
                sourcesActive,
                sourcesTotal
            },
            sources,
            cronConfigured: Boolean((process.env.CRON_SECRET || '').trim()),
            cronEndpoint: '/api/internships/cron-sync'
        });
    } catch (err) {
        res.status(500).json({ error: 'Failed to load internship overview', details: err.message });
    }
});

router.put('/settings', async (req, res) => {
    try {
        const settings = await ensureDefaults();
        if (!settings) return res.status(503).json({ error: 'MongoDB is not connected.' });

        const {
            autoPostEnabled,
            intervalMinutes,
            regionFilter,
            techOnly,
            maxPerSync,
            bannerImageUrl
        } = req.body || {};

        if (typeof autoPostEnabled === 'boolean') settings.autoPostEnabled = autoPostEnabled;
        if (intervalMinutes !== undefined) {
            const mins = Number(intervalMinutes);
            if (Number.isFinite(mins) && mins >= 5 && mins <= 1440) {
                settings.intervalMinutes = Math.round(mins);
                settings.nextSyncAt = new Date(Date.now() + settings.intervalMinutes * 60 * 1000);
            }
        }
        if (['both', 'india', 'global'].includes(regionFilter)) settings.regionFilter = regionFilter;
        if (typeof techOnly === 'boolean') settings.techOnly = techOnly;
        if (maxPerSync !== undefined) {
            const cap = Number(maxPerSync);
            if (Number.isFinite(cap) && cap >= 1 && cap <= 50) {
                settings.maxPerSync = Math.round(cap);
            }
        }
        if (typeof bannerImageUrl === 'string' && bannerImageUrl.trim()) {
            settings.bannerImageUrl = bannerImageUrl.trim();
        }

        await settings.save();
        res.json(settings);
    } catch (err) {
        res.status(500).json({ error: 'Failed to update settings', details: err.message });
    }
});

router.get('/jobs', async (req, res) => {
    try {
        const connected = await ensureMongoConnected();
        if (!connected) return res.status(503).json({ error: 'MongoDB is not connected.' });

        const { status, region, q, limit = 60, page = 1 } = req.query;
        const filter = {};
        if (status && ['queued', 'posted', 'skipped', 'failed'].includes(status)) {
            filter.status = status;
        }
        if (region === 'india') filter.isIndia = true;
        if (region === 'global') filter.isIndia = false;
        if (q && String(q).trim()) {
            const escaped = String(q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const rx = new RegExp(escaped, 'i');
            filter.$or = [{ title: rx }, { company: rx }, { location: rx }, { department: rx }];
        }

        const safeLimit = Math.min(Math.max(Number(limit) || 60, 1), 150);
        const safePage = Math.max(Number(page) || 1, 1);

        const [items, total] = await Promise.all([
            InternshipJob.find(filter)
                .sort({ isIndia: -1, fetchedAt: -1 })
                .skip((safePage - 1) * safeLimit)
                .limit(safeLimit)
                .lean(),
            InternshipJob.countDocuments(filter)
        ]);

        res.json({ items, total, page: safePage, limit: safeLimit });
    } catch (err) {
        res.status(500).json({ error: 'Failed to fetch internship jobs', details: err.message });
    }
});

router.post('/sync', async (req, res) => {
    try {
        const result = await runInternshipSync({
            explicitToken: req.user?.pyToken || '',
            forcePost: Boolean(req.body?.forcePost),
            sourceIds: Array.isArray(req.body?.sourceIds) ? req.body.sourceIds : null
        });
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: 'Sync failed', details: err.message });
    }
});

router.post('/jobs/post', async (req, res) => {
    try {
        const ids = Array.isArray(req.body?.ids)
            ? req.body.ids.filter(id => mongoose.Types.ObjectId.isValid(id))
            : [];
        const limit = Number(req.body?.limit) || 15;
        const result = await postQueuedJobs({
            ids,
            explicitToken: req.user?.pyToken || '',
            limit
        });
        res.json(result);
    } catch (err) {
        res.status(err.statusCode || 500).json({ error: err.message });
    }
});

router.post('/jobs/:id/status', async (req, res) => {
    try {
        const { id } = req.params;
        const { status } = req.body || {};
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ error: 'Invalid job ID' });
        }
        if (!['queued', 'skipped'].includes(status)) {
            return res.status(400).json({ error: 'Status must be queued or skipped' });
        }
        const job = await InternshipJob.findByIdAndUpdate(
            id,
            { status, error: '' },
            { new: true }
        );
        if (!job) return res.status(404).json({ error: 'Job not found' });
        res.json(job);
    } catch (err) {
        res.status(500).json({ error: 'Failed to update job status', details: err.message });
    }
});

router.delete('/jobs/:id', async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ error: 'Invalid job ID' });
        }
        await InternshipJob.findByIdAndDelete(id);
        res.json({ status: 'deleted' });
    } catch (err) {
        res.status(500).json({ error: 'Failed to delete job', details: err.message });
    }
});

// Sources CRUD
router.get('/sources', async (req, res) => {
    try {
        await ensureDefaults();
        const sources = await InternshipSource.find().sort({ enabled: -1, region: 1, label: 1 }).lean();
        res.json(sources);
    } catch (err) {
        res.status(500).json({ error: 'Failed to fetch sources', details: err.message });
    }
});

router.post('/sources', async (req, res) => {
    try {
        const connected = await ensureMongoConnected();
        if (!connected) return res.status(503).json({ error: 'MongoDB is not connected.' });

        const provider = String(req.body?.provider || '').trim().toLowerCase();
        const token = String(req.body?.token || '').trim().toLowerCase();
        const label = String(req.body?.label || '').trim();
        const region = ['India', 'Global', 'India & Global'].includes(req.body?.region)
            ? req.body.region
            : 'Global';
        const verify = req.body?.verify !== false;

        if (!['greenhouse', 'lever', 'ashby', 'remotive', 'arbeitnow'].includes(provider)) {
            return res.status(400).json({ error: 'Unsupported provider' });
        }
        if (!token || !label) {
            return res.status(400).json({ error: 'Company label and board token are required' });
        }

        const existing = await InternshipSource.findOne({ provider, token });
        if (existing) {
            return res.status(409).json({ error: 'This source is already registered' });
        }

        let probeCount = 0;
        if (verify) {
            try {
                const probeJobs = await fetchSourceJobs({ provider, token, label, region });
                probeCount = probeJobs.length;
            } catch (probeErr) {
                return res.status(400).json({
                    error: `Board verification failed (${probeErr.response?.status || probeErr.message}). Check the token.`
                });
            }
        }

        const source = await InternshipSource.create({
            provider,
            token,
            label,
            region,
            enabled: true,
            lastCheckedAt: verify ? new Date() : null,
            lastFound: probeCount
        });
        res.status(201).json(source);
    } catch (err) {
        res.status(500).json({ error: 'Failed to add source', details: err.message });
    }
});

router.patch('/sources/:id', async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ error: 'Invalid source ID' });
        }
        const update = {};
        if (typeof req.body?.enabled === 'boolean') update.enabled = req.body.enabled;
        if (typeof req.body?.label === 'string' && req.body.label.trim()) update.label = req.body.label.trim();
        if (['India', 'Global', 'India & Global'].includes(req.body?.region)) update.region = req.body.region;

        const source = await InternshipSource.findByIdAndUpdate(id, update, { new: true });
        if (!source) return res.status(404).json({ error: 'Source not found' });
        res.json(source);
    } catch (err) {
        res.status(500).json({ error: 'Failed to update source', details: err.message });
    }
});

router.delete('/sources/:id', async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ error: 'Invalid source ID' });
        }
        await InternshipSource.findByIdAndDelete(id);
        res.json({ status: 'deleted' });
    } catch (err) {
        res.status(500).json({ error: 'Failed to delete source', details: err.message });
    }
});

module.exports = router;
