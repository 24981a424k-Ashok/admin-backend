const express = require('express');
const router = express.Router();
const axios = require('axios');
const { PYTHON_API_URL, authenticateAdmin, getPyHeaders, handleProxyError } = require('../middleware/auth');

// GET full audit protocol history from Python backend (PostgreSQL database)
router.get('/', authenticateAdmin, async (req, res) => {
    try {
        const r = await axios.get(`${PYTHON_API_URL}/api/admin/history`, { ...getPyHeaders(req), timeout: 10000 });
        res.json(r.data);
    } catch (err) {
        handleProxyError(res, err, 'Failed to fetch protocol history');
    }
});

module.exports = router;
