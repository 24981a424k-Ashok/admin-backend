const mongoose = require('mongoose');

const InternshipSettingsSchema = new mongoose.Schema({
    key: { type: String, required: true, unique: true, default: 'default' },
    autoPostEnabled: { type: Boolean, default: true },
    intervalMinutes: { type: Number, default: 15, min: 5, max: 1440 },
    regionFilter: {
        type: String,
        enum: ['both', 'india', 'global'],
        default: 'both'
    },
    techOnly: { type: Boolean, default: true },
    maxPerSync: { type: Number, default: 15, min: 1, max: 50 },
    bannerImageUrl: {
        type: String,
        default: 'https://images.unsplash.com/photo-1522071820081-009f0129c71c?auto=format&fit=crop&w=1200&q=80'
    },
    lastSyncAt: { type: Date, default: null },
    syncStartedAt: { type: Date, default: null },
    nextSyncAt: { type: Date, default: null },
    lastSyncStatus: {
        type: String,
        enum: ['idle', 'running', 'success', 'partial', 'error'],
        default: 'idle'
    },
    lastSyncSummary: {
        type: mongoose.Schema.Types.Mixed,
        default: null
    },
    lastError: { type: String, default: '' }
}, { timestamps: true });

module.exports = mongoose.model('InternshipSettings', InternshipSettingsSchema);
