const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const Blueprint = require('../models/Blueprint');
const History = require('../models/History');
const { authenticateAdmin, ensureMongoConnected } = require('../middleware/auth');

// In-Memory fallback only when MongoDB is unreachable
const memoryStore = {
    'Campaign Node': {
        _id: 'mem_default',
        name: 'Campaign Node',
        is_published: false,
        structure: {
            type: 'campaign',
            content: {
                headline: 'Awaiting Connection...',
                imageUrl: '',
                targetUrl: '',
                target_platform: 'both',
                is_published: false
            }
        }
    }
};

// GET all (kept public for compatibility with main backend/services)
router.get('/', async (req, res) => {
    try {
        const connected = await ensureMongoConnected();
        if (connected) {
            const blueprints = await Blueprint.find().sort({ updated_at: -1 }).lean();
            return res.json(blueprints);
        }
        return res.json(Object.values(memoryStore));
    } catch (err) {
        console.error('[Blueprints] List error:', err.message);
        return res.status(500).json({ error: 'Failed to load blueprints', details: err.message });
    }
});

// GET active (called directly by Python backend /api/v2/campaigns/active without auth)
router.get('/active', async (req, res) => {
    try {
        const connected = await ensureMongoConnected();
        if (connected) {
            const blueprint = await Blueprint.findOne({ is_published: true }).sort({ updated_at: -1 }).lean();
            if (blueprint) return res.json(blueprint);
            const latest = await Blueprint.findOne().sort({ updated_at: -1 }).lean();
            return res.json(latest || null);
        }
    } catch (err) {
        console.error('[Blueprints] Active fetch error:', err.message);
    }
    const published = Object.values(memoryStore).find(b => b.is_published);
    return res.json(published || memoryStore['Campaign Node']);
});

// CREATE / UPDATE
router.post('/', authenticateAdmin, async (req, res) => {
    const { name, structure } = req.body || {};
    if (!name || !structure) {
        return res.status(400).json({ error: 'Missing name or structure' });
    }

    const isPublished = Boolean(structure?.content?.is_published);

    try {
        const connected = await ensureMongoConnected();
        if (connected) {
            let blueprint = await Blueprint.findOne({ name });
            if (blueprint) {
                blueprint.structure = structure;
                blueprint.is_published = isPublished;
                blueprint.updated_at = Date.now();
                await blueprint.save();
            } else {
                blueprint = new Blueprint({ name, structure, is_published: isPublished });
                await blueprint.save();
            }

            try {
                await new History({
                    blueprint_id: blueprint._id,
                    structure: blueprint.structure,
                    action: 'save'
                }).save();
            } catch (histErr) {
                console.error('[Blueprints] Failed to save history:', histErr.message);
            }

            return res.json(blueprint);
        }

        memoryStore[name] = {
            _id: memoryStore[name]?._id || `mem_${Date.now()}`,
            name,
            structure,
            is_published: isPublished,
            updated_at: new Date()
        };
        console.warn('[Blueprints] MongoDB not connected; saved to memory only');
        return res.json({ ...memoryStore[name], warning: 'MongoDB disconnected; saved in memory only' });
    } catch (err) {
        console.error('[Blueprints] Save error:', err.message);
        return res.status(500).json({ error: 'Failed to save blueprint', details: err.message });
    }
});

// PUBLISH
router.post('/publish/:id', authenticateAdmin, async (req, res) => {
    const id = req.params.id;
    try {
        const connected = await ensureMongoConnected();
        if (connected && !id.startsWith('mem_')) {
            if (!mongoose.Types.ObjectId.isValid(id)) {
                return res.status(400).json({ error: 'Invalid blueprint ID' });
            }
            const target = await Blueprint.findById(id);
            if (!target) {
                return res.status(404).json({ error: 'Blueprint not found' });
            }

            const nextStructure = target.structure && typeof target.structure === 'object'
                ? {
                    ...target.structure,
                    content: {
                        ...(target.structure.content || {}),
                        is_published: true
                    }
                }
                : target.structure;

            // Publish the target FIRST so a partial failure never leaves zero blueprints published
            const blueprint = await Blueprint.findByIdAndUpdate(
                id,
                { is_published: true, structure: nextStructure, updated_at: Date.now() },
                { new: true }
            );
            await Blueprint.updateMany({ _id: { $ne: id } }, { is_published: false });

            try {
                await new History({
                    blueprint_id: blueprint._id,
                    structure: blueprint.structure,
                    action: 'publish'
                }).save();
            } catch (histErr) {
                console.error('[Blueprints] Failed to save publish history:', histErr.message);
            }

            return res.json(blueprint);
        }

        // Memory fallback when MongoDB is unavailable
        Object.values(memoryStore).forEach(b => {
            b.is_published = false;
            if (b.structure?.content) b.structure.content.is_published = false;
        });
        const memMatch = Object.values(memoryStore).find(b => b._id === id || b.name === id)
            || memoryStore['Campaign Node'];
        if (memMatch) {
            memMatch.is_published = true;
            if (memMatch.structure?.content) memMatch.structure.content.is_published = true;
        }
        return res.json(memMatch || null);
    } catch (err) {
        console.error('[Blueprints] Publish error:', err.message);
        return res.status(500).json({ error: 'Failed to publish blueprint', details: err.message });
    }
});

// GET HISTORY for a specific blueprint
router.get('/history/:id', async (req, res) => {
    try {
        const id = req.params.id;
        const connected = await ensureMongoConnected();
        if (connected && !id.startsWith('mem_') && mongoose.Types.ObjectId.isValid(id)) {
            const history = await History.find({ blueprint_id: id })
                .sort({ timestamp: -1 })
                .limit(20)
                .lean();
            return res.json(history);
        }
        return res.json([]);
    } catch (err) {
        console.error('[Blueprints] History fetch error:', err.message);
        return res.json([]);
    }
});

module.exports = router;
