const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

const PYTHON_API_URL = (process.env.PYTHON_API_URL || 'https://api.uniarc.online').trim().replace(/\/$/, '');

const getJwtSecret = () => {
    const secret = process.env.JWT_SECRET;
    if (!secret || secret === 'supersecretkey_change_me') {
        console.warn('[Security] JWT_SECRET is missing or using a placeholder. Set a strong JWT_SECRET in your environment.');
    }
    return secret || 'supersecretkey_change_me';
};

const authenticateAdmin = (req, res, next) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'No token provided' });
    }
    const token = authHeader.slice(7).trim();
    if (!token) {
        return res.status(401).json({ error: 'No token provided' });
    }
    try {
        const decoded = jwt.verify(token, getJwtSecret());
        req.user = decoded;
        next();
    } catch (err) {
        return res.status(401).json({ error: 'Invalid or expired token' });
    }
};

// Forward the authenticated Python AdminSession token stored inside the relay JWT,
// falling back to ADMIN_SECRET_TOKEN (if configured as a service-operator token).
const getPyHeaders = (req) => {
    const token = (req && req.user && req.user.pyToken)
        || process.env.ADMIN_SECRET_TOKEN
        || process.env.ADMIN_JWT_SECRET
        || '';
    const headers = { 'Content-Type': 'application/json' };
    if (token) {
        headers.Authorization = `Bearer ${token}`;
    }
    return { headers };
};

const handleProxyError = (res, err, fallbackMessage) => {
    if (err.response) {
        const status = err.response.status || 500;
        const data = err.response.data;
        const detail = (data && typeof data === 'object' ? (data.detail || data.error || data.message) : null) || err.message;
        return res.status(status).json({ error: fallbackMessage, details: detail });
    }
    if (err.code === 'ECONNABORTED') {
        return res.status(504).json({ error: `${fallbackMessage} (upstream timeout)`, details: err.message });
    }
    return res.status(502).json({ error: fallbackMessage, details: err.message });
};

let mongoConnectPromise = null;

const ensureMongoConnected = async () => {
    const uri = (process.env.MONGODB_URI || '').trim().replace(/^['"]|['"]$/g, '');
    if (!uri || uri === 'supersecretkey_change_me' || !uri.startsWith('mongodb')) {
        return false;
    }
    if (mongoose.connection.readyState === 1) {
        return true;
    }
    if (!mongoConnectPromise) {
        mongoConnectPromise = mongoose.connect(uri, {
            serverSelectionTimeoutMS: 8000,
            maxPoolSize: 5
        }).then(() => {
            console.log('[MongoDB] Connected to database:', mongoose.connection.name);
            return true;
        }).catch((err) => {
            console.warn('[MongoDB] Connection failed:', err.message);
            mongoConnectPromise = null;
            return false;
        });
    }
    return mongoConnectPromise;
};

module.exports = {
    PYTHON_API_URL,
    getJwtSecret,
    authenticateAdmin,
    getPyHeaders,
    handleProxyError,
    ensureMongoConnected
};
