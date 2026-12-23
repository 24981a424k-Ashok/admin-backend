const mongoose = require('mongoose');

const InternshipSourceSchema = new mongoose.Schema({
    provider: {
        type: String,
        enum: ['greenhouse', 'lever', 'ashby', 'remotive', 'arbeitnow'],
        required: true
    },
    token: { type: String, required: true, trim: true },
    label: { type: String, required: true, trim: true },
    region: {
        type: String,
        enum: ['India', 'Global', 'India & Global'],
        default: 'Global'
    },
    enabled: { type: Boolean, default: true },
    lastCheckedAt: { type: Date, default: null },
    lastFound: { type: Number, default: 0 },
    lastError: { type: String, default: '' }
}, { timestamps: true });

InternshipSourceSchema.index({ provider: 1, token: 1 }, { unique: true });

module.exports = mongoose.model('InternshipSource', InternshipSourceSchema);
