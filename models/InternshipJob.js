const mongoose = require('mongoose');

const InternshipJobSchema = new mongoose.Schema({
    dedupKey: { type: String, required: true, unique: true, index: true },
    sourceId: { type: mongoose.Schema.Types.ObjectId, ref: 'InternshipSource', default: null },
    provider: { type: String, required: true },
    company: { type: String, required: true, trim: true },
    title: { type: String, required: true, trim: true },
    location: { type: String, default: 'Global' },
    country: { type: String, default: 'Global', index: true },
    isIndia: { type: Boolean, default: false, index: true },
    isRemote: { type: Boolean, default: false },
    isTech: { type: Boolean, default: true },
    department: { type: String, default: '' },
    summary: { type: String, default: '' },
    applyUrl: { type: String, required: true },
    normalizedUrl: { type: String, default: '', index: true },
    category: { type: String, default: 'Scholarships & Internships' },
    status: {
        type: String,
        enum: ['queued', 'posted', 'skipped', 'failed'],
        default: 'queued',
        index: true
    },
    postedArticleId: { type: String, default: '' },
    error: { type: String, default: '' },
    fetchedAt: { type: Date, default: Date.now, index: true },
    postedAt: { type: Date, default: null }
}, { timestamps: true });

module.exports = mongoose.model('InternshipJob', InternshipJobSchema);
