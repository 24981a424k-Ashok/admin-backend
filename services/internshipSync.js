const axios = require('axios');
const crypto = require('crypto');
const InternshipSource = require('../models/InternshipSource');
const InternshipJob = require('../models/InternshipJob');
const InternshipSettings = require('../models/InternshipSettings');
const { PYTHON_API_URL, ensureMongoConnected } = require('../middleware/auth');

const USER_AGENT = 'UniIntel-Internship-Relay/1.0';
const FETCH_TIMEOUT_MS = 6000;
const POST_TIMEOUT_MS = 8000;
const CONCURRENCY = 12;
const POST_CONCURRENCY = 3;
const SYNC_LOCK_TTL_MS = 2 * 60 * 1000;

// Verified live HTTP 200 public ATS boards & feeds (keyless official JSON APIs)
const DEFAULT_SOURCES = [
    // India Tech Companies
    { provider: 'lever', token: 'paytm', label: 'Paytm', region: 'India', enabled: true },
    { provider: 'greenhouse', token: 'groww', label: 'Groww', region: 'India', enabled: true },
    { provider: 'lever', token: 'zeta', label: 'Zeta', region: 'India', enabled: true },
    { provider: 'greenhouse', token: 'razorpaysoftwareprivatelimited', label: 'Razorpay', region: 'India', enabled: true },
    { provider: 'lever', token: 'meesho', label: 'Meesho', region: 'India', enabled: true },
    { provider: 'lever', token: 'cred', label: 'CRED', region: 'India', enabled: true },
    { provider: 'ashby', token: 'sarvam', label: 'Sarvam AI', region: 'India', enabled: true },
    { provider: 'greenhouse', token: 'inmobi', label: 'InMobi', region: 'India & Global', enabled: true },

    // Global Tech Companies (many with Bengaluru / Hyderabad / Remote roles)
    { provider: 'greenhouse', token: 'stripe', label: 'Stripe', region: 'India & Global', enabled: true },
    { provider: 'greenhouse', token: 'coinbase', label: 'Coinbase', region: 'India & Global', enabled: true },
    { provider: 'greenhouse', token: 'databricks', label: 'Databricks', region: 'India & Global', enabled: true },
    { provider: 'greenhouse', token: 'robinhood', label: 'Robinhood', region: 'Global', enabled: true },
    { provider: 'greenhouse', token: 'elastic', label: 'Elastic', region: 'India & Global', enabled: true },
    { provider: 'greenhouse', token: 'anthropic', label: 'Anthropic', region: 'Global', enabled: true },
    { provider: 'greenhouse', token: 'rubrik', label: 'Rubrik', region: 'India & Global', enabled: true },
    { provider: 'greenhouse', token: 'pinterest', label: 'Pinterest', region: 'Global', enabled: true },
    { provider: 'greenhouse', token: 'airbnb', label: 'Airbnb', region: 'Global', enabled: true },
    { provider: 'greenhouse', token: 'cloudflare', label: 'Cloudflare', region: 'Global', enabled: true },
    { provider: 'greenhouse', token: 'mongodb', label: 'MongoDB', region: 'India & Global', enabled: true },
    { provider: 'greenhouse', token: 'figma', label: 'Figma', region: 'Global', enabled: true },
    { provider: 'greenhouse', token: 'dropbox', label: 'Dropbox', region: 'Global', enabled: true },
    { provider: 'greenhouse', token: 'twilio', label: 'Twilio', region: 'India & Global', enabled: true },
    { provider: 'greenhouse', token: 'zscaler', label: 'Zscaler', region: 'India & Global', enabled: true },
    { provider: 'greenhouse', token: 'okta', label: 'Okta', region: 'India & Global', enabled: true },
    { provider: 'lever', token: 'palantir', label: 'Palantir', region: 'Global', enabled: true },
    { provider: 'ashby', token: 'ramp', label: 'Ramp', region: 'Global', enabled: true },
    { provider: 'ashby', token: 'notion', label: 'Notion', region: 'Global', enabled: true },
    { provider: 'ashby', token: 'perplexity', label: 'Perplexity', region: 'Global', enabled: true },
    { provider: 'ashby', token: 'openai', label: 'OpenAI', region: 'Global', enabled: true },

    // Open Aggregator Feeds
    { provider: 'arbeitnow', token: 'feed', label: 'Arbeitnow EU/UK', region: 'Global', enabled: true },
    { provider: 'remotive', token: 'feed', label: 'Remotive Remote', region: 'Global', enabled: true }
];

const INDIA_PATTERN = /\b(india|bengaluru|bangalore|hyderabad|pune|mumbai|delhi|new delhi|noida|gurgaon|gurugram|chennai|kolkata|ahmedabad|jaipur|kochi|indore|coimbatore|chandigarh|thiruvananthapuram|trivandrum|bharat)\b/i;

const TECH_TITLE_PATTERN = /\b(software|engineer|engineering|developer|dev|swe|sde|frontend|front[- ]end|backend|back[- ]end|full[- ]?stack|mobile|android|ios|flutter|react|node|python|java|golang|rust|web|cloud|devops|sre|platform|infrastructure|security|cyber|infosec|data|analytics|analyst|machine learning|ml|ai|artificial intelligence|deep learning|nlp|llm|research scientist|computer science|applied scientist|product design|ux|ui|product manager|product management|hardware|firmware|embedded|robotics|chip|asic|silicon|fpga|qa|quality assurance|sdet|automation|systems|database|network|blockchain|web3|quantitative|quant|compiler|graphics|game)\b/i;

const NON_TECH_TITLE_PATTERN = /\b(talent acquisition|recruiting|recruiter|human resources|\bhr\b|procurement|payroll|accounting|accountant|bookkeep|sales|business development|business growth|partnerships|customer support|customer success|legal|counsel|paralegal|communications|public relations|\bpr\b|social media|content writer|copywriter|brand|events|office manager|admin assistant|executive assistant|real estate|workplace|supply chain|logistics|operations intern|finance intern|tax\b|audit\b|actuarial|marketing)\b/i;

const INTERN_POSITIVE = /\b(intern|interns|internship|co[- ]?op|student trainee|summer analyst|apprentice|apprenticeship)\b/i;
const INTERN_NEGATIVE = /\b(internal audit|internal comms|internal tools lead|director|vp |vice president|staff engineer|principal engineer)\b/i;

const COUNTRY_RULES = [
    [INDIA_PATTERN, 'India'],
    [/\b(united states|usa|u\.s\.|san francisco|new york|nyc|seattle|austin|boston|chicago|los angeles|mountain view|palo alto|menlo park|sunnyvale|san jose|redmond|bellevue|atlanta|denver|california|texas|washington)\b/i, 'USA'],
    [/\b(united kingdom|uk|london|cambridge|oxford|manchester|edinburgh|bristol)\b/i, 'UK'],
    [/\b(canada|toronto|vancouver|montreal|waterloo|ottawa|calgary)\b/i, 'Canada'],
    [/\b(germany|berlin|munich|münchen|hamburg|frankfurt|stuttgart|cologne)\b/i, 'Germany'],
    [/\b(singapore)\b/i, 'Singapore'],
    [/\b(france|paris|lyon|toulouse)\b/i, 'France'],
    [/\b(ireland|dublin)\b/i, 'Ireland'],
    [/\b(netherlands|amsterdam|rotterdam|eindhoven)\b/i, 'Netherlands'],
    [/\b(switzerland|zurich|zürich|geneva|lausanne)\b/i, 'Switzerland'],
    [/\b(australia|sydney|melbourne|brisbane)\b/i, 'Australia'],
    [/\b(japan|tokyo|osaka)\b/i, 'Japan'],
    [/\b(poland|warsaw|krakow|wroclaw)\b/i, 'Poland'],
    [/\b(spain|madrid|barcelona)\b/i, 'Spain'],
    [/\b(sweden|stockholm)\b/i, 'Sweden'],
    [/\b(brazil|sao paulo|são paulo)\b/i, 'Brazil'],
    [/\b(uae|dubai|abu dhabi)\b/i, 'UAE']
];

const stripHtml = (raw = '') => {
    if (!raw) return '';
    return String(raw)
        .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ')
        .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ')
        .replace(/<br\s*\/?>/gi, ' ')
        .replace(/<\/p>|<\/li>|<\/div>|<\/h[1-6]>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&#x27;/gi, "'")
        .replace(/&#(\d+);/g, (_, dec) => {
            const code = Number(dec);
            return Number.isFinite(code) && code > 0 && code < 65536 ? String.fromCharCode(code) : ' ';
        })
        .replace(/\s+/g, ' ')
        .trim();
};

const truncateText = (text = '', maxLen = 520) => {
    const clean = String(text || '').trim();
    if (clean.length <= maxLen) return clean;
    const sliced = clean.slice(0, maxLen);
    const lastSpace = sliced.lastIndexOf(' ');
    return (lastSpace > 120 ? sliced.slice(0, lastSpace) : sliced).trim() + '...';
};

const isInternshipRole = (title = '', employmentType = '', commitment = '') => {
    const t = String(title || '').trim();
    const meta = `${employmentType || ''} ${commitment || ''}`.trim();
    if (!t) return false;
    if (INTERN_NEGATIVE.test(t)) return false;
    if (INTERN_POSITIVE.test(t)) return true;
    return /\b(intern|internship|co[- ]?op)\b/i.test(meta);
};

const isTechRole = (title = '', department = '') => {
    const t = String(title || '').trim();
    const dept = String(department || '').trim();
    const hasTechInTitle = TECH_TITLE_PATTERN.test(t);
    if (NON_TECH_TITLE_PATTERN.test(t) && !/\b(software|engineer|engineering|developer|swe|sde|data science|machine learning|ml|ai|security|cyber|devops|sre|cloud|backend|frontend|full[- ]?stack|mobile|android|ios|hardware|firmware|embedded|robotics)\b/i.test(t)) {
        return false;
    }
    if (hasTechInTitle) return true;
    // Allow generic "Intern" titles only when the department is clearly technical
    return /\b(engineering|software|data science|machine learning|ai|security|infrastructure|platform|product design|analytics|research)\b/i.test(dept);
};

const detectCountry = (location = '', sourceRegion = 'Global') => {
    const loc = String(location || '');
    for (const [regex, country] of COUNTRY_RULES) {
        if (regex.test(loc)) return country;
    }
    if (sourceRegion === 'India') return 'India';
    return 'Global';
};

const makeDedupKey = (provider, token, externalId, applyUrl) => {
    if (externalId) {
        return `${provider}:${token}:${String(externalId).trim().toLowerCase()}`;
    }
    const normUrl = String(applyUrl || '').trim().toLowerCase().split('?')[0];
    return `${provider}:${crypto.createHash('sha1').update(normUrl).digest('hex').slice(0, 16)}`;
};

const ensureDefaults = async () => {
    const connected = await ensureMongoConnected();
    if (!connected) return null;

    let settings = await InternshipSettings.findOne({ key: 'default' });
    if (!settings) {
        settings = await InternshipSettings.create({
            key: 'default',
            autoPostEnabled: true,
            intervalMinutes: 15,
            regionFilter: 'both',
            techOnly: true,
            maxPerSync: 8,
            nextSyncAt: new Date(Date.now() + 15 * 60 * 1000)
        });
    }

    const sourceCount = await InternshipSource.countDocuments();
    if (sourceCount === 0) {
        await InternshipSource.insertMany(DEFAULT_SOURCES, { ordered: false }).catch(() => {});
    }

    return settings;
};

// Fetchers for each supported official public JSON API
const fetchSourceJobs = async (source) => {
    const http = axios.create({
        timeout: FETCH_TIMEOUT_MS,
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }
    });

    const jobs = [];
    const { provider, token, label, region } = source;

    if (provider === 'greenhouse') {
        const url = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(token)}/jobs?content=true`;
        const { data } = await http.get(url);
        const list = Array.isArray(data?.jobs) ? data.jobs : [];
        for (const j of list) {
            const title = j.title || '';
            if (!isInternshipRole(title)) continue;
            const location = j.location?.name || region || 'Global';
            const department = (j.departments || []).map(d => d.name).filter(Boolean).join(', ');
            const rawSummary = stripHtml(j.content || '');
            jobs.push({
                externalId: j.id,
                provider,
                company: label,
                title,
                location,
                department,
                summary: truncateText(rawSummary, 480),
                applyUrl: j.absolute_url || '',
                sourceRegion: region
            });
        }
    } else if (provider === 'lever') {
        const url = `https://api.lever.co/v0/postings/${encodeURIComponent(token)}?mode=json`;
        const { data } = await http.get(url);
        const list = Array.isArray(data) ? data : [];
        for (const j of list) {
            const title = j.text || '';
            const commitment = j.categories?.commitment || '';
            if (!isInternshipRole(title, '', commitment)) continue;
            const location = j.categories?.location
                || (Array.isArray(j.categories?.allLocations) ? j.categories.allLocations.join(', ') : '')
                || region
                || 'Global';
            const department = [j.categories?.team, j.categories?.department].filter(Boolean).join(' / ');
            const rawSummary = stripHtml(j.descriptionPlain || j.description || '');
            jobs.push({
                externalId: j.id,
                provider,
                company: label,
                title,
                location,
                department,
                summary: truncateText(rawSummary, 480),
                applyUrl: j.hostedUrl || j.applyUrl || '',
                sourceRegion: region
            });
        }
    } else if (provider === 'ashby') {
        const url = `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(token)}`;
        const { data } = await http.get(url);
        const list = Array.isArray(data?.jobs) ? data.jobs : [];
        for (const j of list) {
            if (j.isListed === false) continue;
            const title = j.title || '';
            const employmentType = j.employmentType || '';
            if (!isInternshipRole(title, employmentType)) continue;
            const secondary = Array.isArray(j.secondaryLocations)
                ? j.secondaryLocations.map(l => l.location).filter(Boolean)
                : [];
            const location = [j.location, ...secondary].filter(Boolean).join(', ') || region || 'Global';
            const department = j.department || j.team || '';
            const rawSummary = stripHtml(j.descriptionPlain || j.descriptionHtml || '');
            jobs.push({
                externalId: j.id || j.jobUrl,
                provider,
                company: label,
                title,
                location,
                department,
                summary: truncateText(rawSummary, 480),
                applyUrl: j.jobUrl || j.applyUrl || '',
                sourceRegion: region
            });
        }
    } else if (provider === 'remotive') {
        const { data } = await http.get('https://remotive.com/api/remote-jobs?search=intern');
        const list = Array.isArray(data?.jobs) ? data.jobs : [];
        for (const j of list) {
            const title = j.title || '';
            if (!isInternshipRole(title, j.job_type)) continue;
            const location = j.candidate_required_location || 'Remote / Global';
            const rawSummary = stripHtml(j.description || '');
            jobs.push({
                externalId: j.id,
                provider,
                company: j.company_name || label,
                title,
                location,
                department: j.category || '',
                summary: truncateText(rawSummary, 480),
                applyUrl: j.url || '',
                sourceRegion: 'Global'
            });
        }
    } else if (provider === 'arbeitnow') {
        const { data } = await http.get('https://www.arbeitnow.com/api/job-board-api');
        const list = Array.isArray(data?.data) ? data.data : [];
        for (const j of list) {
            const title = j.title || '';
            const jobTypes = Array.isArray(j.job_types) ? j.job_types.join(' ') : '';
            if (!isInternshipRole(title, jobTypes)) continue;
            const location = j.remote ? `${j.location || 'Europe'} (Remote)` : (j.location || 'Europe');
            const rawSummary = stripHtml(j.description || '');
            jobs.push({
                externalId: j.slug || j.url,
                provider,
                company: j.company_name || label,
                title,
                location,
                department: Array.isArray(j.tags) ? j.tags.join(', ') : '',
                summary: truncateText(rawSummary, 480),
                applyUrl: j.url || '',
                sourceRegion: 'Global'
            });
        }
    }

    return jobs.filter(j => j.title && j.applyUrl);
};

// Cached upstream Python session for unattended 15-min cron runs
let cachedPyAuth = { token: null, expiresAt: 0 };

const resolvePythonToken = async (explicitToken = '') => {
    if (explicitToken) {
        return { token: explicitToken, mode: 'admin_session' };
    }
    if (process.env.ADMIN_SECRET_TOKEN) {
        return { token: process.env.ADMIN_SECRET_TOKEN, mode: 'operator_token' };
    }
    if (cachedPyAuth.token && cachedPyAuth.expiresAt > Date.now()) {
        return { token: cachedPyAuth.token, mode: 'cached_login' };
    }

    const email = (process.env.PYTHON_ADMIN_EMAIL || process.env.ADMIN_EMAIL || '')
        .replace(/['"]/g, '').split(',')[0].trim();
    const password = (process.env.PYTHON_ADMIN_PASSWORD || process.env.ADMIN_PASSWORD || '')
        .replace(/['"]/g, '').trim();

    if (!email || !password) {
        return { token: '', mode: 'unavailable', error: 'No upstream token or Python admin credentials configured' };
    }

    try {
        const res = await axios.post(
            `${PYTHON_API_URL}/api/admin/login`,
            { email, password },
            { headers: { 'Content-Type': 'application/json' }, timeout: 12000 }
        );
        const token = res.data?.token;
        if (token) {
            cachedPyAuth = { token, expiresAt: Date.now() + 50 * 60 * 1000 };
            return { token, mode: 'auto_login' };
        }
    } catch (err) {
        const detail = err.response?.data?.detail || err.message;
        return { token: '', mode: 'login_failed', error: `Upstream login failed: ${detail}` };
    }

    return { token: '', mode: 'unavailable', error: 'Python login returned no token' };
};

const normalizeApplyUrl = (raw = '') => String(raw || '').trim().toLowerCase().split('?')[0].split('#')[0].replace(/\/+$/, '');

const buildArticlePayload = (job, bannerImageUrl) => {
    const cleanTitleBase = `${job.company} — ${job.title}`;
    // Python student_filter.py matches "internship(s)", NOT singular "intern", so ensure the literal word is in the title.
    const title = /\binternships?\b/i.test(cleanTitleBase)
        ? cleanTitleBase
        : `${cleanTitleBase} (Internship)`;

    const modeLabel = job.isRemote ? 'Remote' : 'On-site / Hybrid';
    const descParts = [
        `${job.company} is hiring for a tech internship: ${job.title}.`,
        `Location: ${job.location} (${modeLabel}).`,
        job.department ? `Team: ${job.department}.` : '',
        job.summary ? job.summary : 'Review the official posting for eligibility, stipend, and application deadline.'
    ].filter(Boolean);
    const fullContent = descParts.join(' ');

    const safeBanner = (bannerImageUrl || '').trim()
        || 'https://images.unsplash.com/photo-1522071820081-009f0129c71c?auto=format&fit=crop&w=1200&q=80';

    return {
        title: title.slice(0, 180),
        content: fullContent,
        description: truncateText(fullContent, 380),
        category: 'Scholarships & Internships',
        sub_category: 'Student',
        country: job.country || 'Global',
        impact_score: job.isIndia ? 8 : 7,
        credibility_score: 9.5,
        bias_rating: 'Neutral',
        sentiment: 'Positive',
        lang: 'english',
        image_url: safeBanner,
        image_url_manual: safeBanner,
        redirect_url: job.applyUrl,
        access_link: job.applyUrl,
        why_it_matters: `Direct tech internship opening at ${job.company} (${job.location}).`,
        who_is_affected: job.isIndia
            ? 'Indian university students, CS/IT graduates, and engineering interns'
            : 'Global university students, remote tech interns, and engineering graduates',
        summary_bullets: [
            `Company: ${job.company}`,
            `Location: ${job.location} (${modeLabel})`,
            `Source: ${job.provider.toUpperCase()} verified careers board`,
            'Apply directly through the official company link'
        ],
        impact_tags: ['Internship', 'Tech', job.isIndia ? 'India' : job.country || 'Global', job.provider]
    };
};

const postSingleJob = async (job, pyToken, bannerImageUrl) => {
    const payload = buildArticlePayload(job, bannerImageUrl);
    try {
        const res = await axios.post(
            `${PYTHON_API_URL}/api/admin/articles`,
            payload,
            {
                headers: {
                    Authorization: `Bearer ${pyToken}`,
                    'Content-Type': 'application/json'
                },
                timeout: POST_TIMEOUT_MS
            }
        );
        job.status = 'posted';
        job.postedArticleId = String(res.data?.id || '');
        job.postedAt = new Date();
        job.error = '';
        await job.save();
        return { ok: true, id: job.postedArticleId };
    } catch (err) {
        const status = err.response?.status;
        if (status === 401 || status === 403) {
            cachedPyAuth = { token: null, expiresAt: 0 };
        }
        const detail = err.response?.data?.detail || err.response?.data?.error || err.message;
        job.status = 'failed';
        job.error = String(detail).slice(0, 300);
        await job.save();
        return { ok: false, error: job.error };
    }
};

const runInBatches = async (items, size, fn) => {
    const results = [];
    for (let i = 0; i < items.length; i += size) {
        const slice = items.slice(i, i + size);
        const batch = await Promise.allSettled(slice.map(fn));
        results.push(...batch);
    }
    return results;
};

let syncInFlight = false;

const runInternshipSync = async ({ explicitToken = '', forcePost = false, sourceIds = null } = {}) => {
    if (syncInFlight) {
        return { status: 'busy', message: 'A sync cycle is already running. Please wait a few seconds.' };
    }
    const connected = await ensureMongoConnected();
    if (!connected) {
        return { status: 'error', error: 'MongoDB is not connected.' };
    }

    syncInFlight = true;
    const startedAt = Date.now();
    await ensureDefaults();

    // Acquire atomic MongoDB lock (auto-expires after 2 min so Vercel timeouts can never permanently stick)
    const lockCutoff = new Date(Date.now() - SYNC_LOCK_TTL_MS);
    const settings = await InternshipSettings.findOneAndUpdate(
        {
            key: 'default',
            $or: [
                { lastSyncStatus: { $ne: 'running' } },
                { syncStartedAt: null },
                { syncStartedAt: { $lt: lockCutoff } }
            ]
        },
        {
            $set: {
                lastSyncStatus: 'running',
                syncStartedAt: new Date(),
                lastError: ''
            }
        },
        { new: true }
    );

    if (!settings) {
        syncInFlight = false;
        return { status: 'busy', message: 'A sync cycle is already running. Please wait a few seconds.' };
    }

    const summary = {
        fetched: 0,
        matched: 0,
        newlyDiscovered: 0,
        posted: 0,
        skippedDuplicates: 0,
        failed: 0,
        sourcesChecked: 0,
        sourceErrors: 0,
        authMode: 'none'
    };

    try {
        const sourceQuery = { enabled: true };
        if (Array.isArray(sourceIds) && sourceIds.length > 0) {
            sourceQuery._id = { $in: sourceIds };
        }
        const sources = await InternshipSource.find(sourceQuery).sort({ region: 1, label: 1 });
        summary.sourcesChecked = sources.length;

        const fetchedCandidates = [];

        await runInBatches(sources, CONCURRENCY, async (source) => {
            try {
                const jobs = await fetchSourceJobs(source);
                source.lastCheckedAt = new Date();
                source.lastFound = jobs.length;
                source.lastError = '';
                await source.save();
                summary.fetched += jobs.length;
                for (const j of jobs) {
                    fetchedCandidates.push({ job: j, source });
                }
            } catch (err) {
                summary.sourceErrors += 1;
                source.lastCheckedAt = new Date();
                source.lastError = String(err.response?.status || err.code || err.message).slice(0, 200);
                await source.save();
            }
        });

        // Filter candidates first, then deduplicate using bounded $in queries (dedupKey + normalized applyUrl)
        const pending = [];
        for (const { job, source } of fetchedCandidates) {
            const country = detectCountry(job.location, job.sourceRegion);
            const isIndia = country === 'India' || INDIA_PATTERN.test(job.location);
            const isRemote = /\bremote|anywhere|work from home|wfh\b/i.test(job.location);
            const isTech = isTechRole(job.title, job.department);

            if (settings.techOnly && !isTech) continue;
            if (settings.regionFilter === 'india' && !isIndia) continue;
            if (settings.regionFilter === 'global' && isIndia) continue;

            summary.matched += 1;

            const dedupKey = makeDedupKey(job.provider, source.token, job.externalId, job.applyUrl);
            const normUrl = normalizeApplyUrl(job.applyUrl);
            pending.push({ job, source, country, isIndia, isRemote, isTech, dedupKey, normUrl });
        }

        const candidateKeys = [...new Set(pending.map(p => p.dedupKey))];
        const candidateNormUrls = [...new Set(pending.map(p => p.normUrl).filter(Boolean))];
        const candidateRawUrls = [...new Set(pending.map(p => p.job.applyUrl).filter(Boolean))];
        const existingDocs = candidateKeys.length > 0
            ? await InternshipJob.find(
                {
                    $or: [
                        { dedupKey: { $in: candidateKeys } },
                        ...(candidateNormUrls.length > 0 ? [{ normalizedUrl: { $in: candidateNormUrls } }] : []),
                        { applyUrl: { $in: candidateRawUrls } }
                    ]
                },
                { dedupKey: 1, applyUrl: 1, normalizedUrl: 1 }
            ).lean()
            : [];

        const existingKeys = new Set(existingDocs.map(d => d.dedupKey));
        const existingUrls = new Set(
            existingDocs.map(d => d.normalizedUrl || normalizeApplyUrl(d.applyUrl)).filter(Boolean)
        );

        const newDocs = [];
        for (const item of pending) {
            const { job, source, country, isIndia, isRemote, isTech, dedupKey, normUrl } = item;
            if (existingKeys.has(dedupKey) || (normUrl && existingUrls.has(normUrl))) {
                summary.skippedDuplicates += 1;
                continue;
            }
            existingKeys.add(dedupKey);
            if (normUrl) existingUrls.add(normUrl);

            newDocs.push({
                dedupKey,
                sourceId: source._id,
                provider: job.provider,
                company: job.company,
                title: job.title,
                location: job.location,
                country: isIndia ? 'India' : country,
                isIndia,
                isRemote,
                isTech,
                department: job.department,
                summary: job.summary,
                applyUrl: job.applyUrl,
                normalizedUrl: normUrl,
                category: 'Scholarships & Internships',
                status: 'queued',
                fetchedAt: new Date()
            });
        }

        if (newDocs.length > 0) {
            // Prioritize India tech internships first so fresh India listings get posted first
            newDocs.sort((a, b) => Number(b.isIndia) - Number(a.isIndia));
            try {
                const inserted = await InternshipJob.insertMany(newDocs, { ordered: false });
                summary.newlyDiscovered = inserted.length;
            } catch (err) {
                if (Array.isArray(err.insertedDocs)) {
                    summary.newlyDiscovered = err.insertedDocs.length;
                }
            }
        }

        // Auto-post queued jobs to the Student Dashboard if enabled (or forced manually)
        const shouldPost = forcePost || settings.autoPostEnabled;
        if (shouldPost) {
            const authInfo = await resolvePythonToken(explicitToken);
            summary.authMode = authInfo.mode;

            if (!authInfo.token) {
                settings.lastError = authInfo.error || 'Unable to authenticate with Python backend to auto-post.';
            } else {
                const toPost = await InternshipJob.find({ status: 'queued' })
                    .sort({ isIndia: -1, fetchedAt: -1 })
                    .limit(settings.maxPerSync || 8);

                const postResults = await runInBatches(toPost, POST_CONCURRENCY, async (jobDoc) => {
                    return postSingleJob(jobDoc, authInfo.token, settings.bannerImageUrl);
                });
                for (const res of postResults) {
                    if (res.status === 'fulfilled' && res.value?.ok) {
                        summary.posted += 1;
                    } else {
                        summary.failed += 1;
                    }
                }
            }
        }

        summary.durationMs = Date.now() - startedAt;
        settings.lastSyncAt = new Date();
        settings.syncStartedAt = null;
        settings.nextSyncAt = new Date(Date.now() + (settings.intervalMinutes || 15) * 60 * 1000);
        settings.lastSyncSummary = summary;
        settings.lastSyncStatus = (summary.failed > 0 || summary.sourceErrors > 0 || settings.lastError)
            ? 'partial'
            : 'success';
        await settings.save();

        return { status: settings.lastSyncStatus, summary, error: settings.lastError || null };
    } catch (err) {
        summary.durationMs = Date.now() - startedAt;
        settings.lastSyncAt = new Date();
        settings.syncStartedAt = null;
        settings.nextSyncAt = new Date(Date.now() + (settings.intervalMinutes || 15) * 60 * 1000);
        settings.lastSyncStatus = 'error';
        settings.lastError = err.message;
        settings.lastSyncSummary = summary;
        await settings.save().catch(() => {});
        return { status: 'error', summary, error: err.message };
    } finally {
        syncInFlight = false;
    }
};

const postQueuedJobs = async ({ ids = [], explicitToken = '', limit = 15 } = {}) => {
    const connected = await ensureMongoConnected();
    if (!connected) throw new Error('MongoDB is not connected.');

    const settings = await ensureDefaults();
    const authInfo = await resolvePythonToken(explicitToken);
    if (!authInfo.token) {
        const err = new Error(authInfo.error || 'Upstream authentication unavailable');
        err.statusCode = 403;
        throw err;
    }

    const query = Array.isArray(ids) && ids.length > 0
        ? { _id: { $in: ids }, status: { $in: ['queued', 'failed', 'skipped'] } }
        : { status: 'queued' };

    const jobs = await InternshipJob.find(query)
        .sort({ isIndia: -1, fetchedAt: -1 })
        .limit(Math.min(limit || 15, 50));

    let posted = 0;
    let failed = 0;
    for (const jobDoc of jobs) {
        const r = await postSingleJob(jobDoc, authInfo.token, settings.bannerImageUrl);
        if (r.ok) posted += 1;
        else failed += 1;
    }
    return { posted, failed, total: jobs.length };
};

let schedulerTimer = null;

const startInternshipScheduler = () => {
    if (schedulerTimer) return;
    const intervalMs = 15 * 60 * 1000;
    console.log('[Internships] 15-minute background scheduler armed');
    schedulerTimer = setInterval(async () => {
        try {
            const settings = await ensureDefaults();
            if (!settings || !settings.autoPostEnabled) return;
            console.log('[Internships] Running scheduled 15-minute sync...');
            const result = await runInternshipSync({ forcePost: false });
            console.log('[Internships] Scheduled sync complete:', JSON.stringify(result.summary));
        } catch (err) {
            console.error('[Internships] Scheduled sync error:', err.message);
        }
    }, intervalMs);
    if (schedulerTimer.unref) schedulerTimer.unref();
};

module.exports = {
    DEFAULT_SOURCES,
    ensureDefaults,
    fetchSourceJobs,
    runInternshipSync,
    postQueuedJobs,
    startInternshipScheduler,
    buildArticlePayload,
    normalizeApplyUrl,
    isInternshipRole,
    isTechRole,
    detectCountry
};
