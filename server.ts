import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import sqlite3 from 'sqlite3';
import { open, Database } from 'sqlite';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import cors from 'cors';
import { v4 as uuidv4 } from 'uuid';
import { fileURLToPath } from 'url';
import path from 'path';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = 3000;
const JWT_SECRET = 'trekking-ally-local-secret-12345';

app.use(express.json());
app.use(cors());
app.use(express.static(__dirname));

let db: Database;

// ---------------------------------------------------------------------------
// OSM Nominatim geocoding — fetches real coordinates from the same OpenStreetMap
// source that Leaflet uses for map tiles. Runs once per trail that has no coords.
//
// Strategy: Nominatim matches on OSM node/way names exactly. Trail names in the
// DB may include suffixes like "Trek", "Fort", "Peak" that don't exist as OSM
// node names, or OSM may use a slightly different spelling. We therefore try
// multiple progressively-simplified queries until one returns a result:
//
//   1. Full name + "Maharashtra India"         e.g. "Kothaligad Fort Maharashtra India"
//   2. Strip common trekking suffixes + region e.g. "Kothaligad Maharashtra India"
//   3. Stripped name, country only             e.g. "Kothaligad India"
//   4. First word + region                     e.g. "Kothaligad Maharashtra India"
//   5. First word, country only                e.g. "Kothaligad India"
//   6. Bare full name (last resort)            e.g. "Kothaligad Fort"
//
// Among all candidates returned we pick the one geographically closest to the
// centre of Maharashtra so we don't accidentally land on a namesake abroad.
// ---------------------------------------------------------------------------

const MH_CENTER = { lat: 19.7515, lon: 75.7139 };

function distanceDeg(lat1: number, lon1: number, lat2: number, lon2: number): number {
    return Math.sqrt((lat1 - lat2) ** 2 + (lon1 - lon2) ** 2);
}

// Words commonly appended to trek names that rarely appear as OSM node names
const TREKKING_SUFFIXES = new Set([
    'trek', 'trekking', 'trail', 'hike', 'hiking',
    'fort', 'peak', 'hill', 'top', 'base', 'camp', 'point'
]);

function buildSearchVariants(name: string): string[] {
    const words = name.trim().split(/\s+/);
    const coreWords = words.filter(w => !TREKKING_SUFFIXES.has(w.toLowerCase()));
    const core = coreWords.length > 0 ? coreWords.join(' ') : words[0];
    const first = words[0];

    const candidates = [
        `${name} Maharashtra India`,    // full name with region
        `${core} Maharashtra India`,    // suffix-stripped name with region
        `${core} India`,               // suffix-stripped, country only
        `${first} Maharashtra India`,  // first word with region
        `${first} India`,              // first word, country only
        name,                          // bare full name, absolute last resort
    ];

    return [...new Set(candidates)].filter(v => v.trim().length > 2);
}

async function nominatimSearch(query: string): Promise<any[]> {
    const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(query)}&format=json&limit=5`;
    const res = await fetch(url, {
        headers: { 'User-Agent': 'TrekkingAlly/1.0 (local development app)' }
    });
    if (!res.ok) return [];
    return await res.json() as any[];
}

async function geocodeTrailFromOSM(trailName: string): Promise<{ lat: number; lon: number } | null> {
    const variants = buildSearchVariants(trailName);
    console.log(`[Geocode] "${trailName}" — trying ${variants.length} query variants`);

    for (const query of variants) {
        try {
            const results = await nominatimSearch(query);

            if (results.length === 0) {
                console.log(`[Geocode]   ✗ no results: "${query}"`);
            } else {
                // Pick the result geographically closest to Maharashtra centre
                const best = results.reduce((a: any, b: any) => {
                    const da = distanceDeg(parseFloat(a.lat), parseFloat(a.lon), MH_CENTER.lat, MH_CENTER.lon);
                    const db_ = distanceDeg(parseFloat(b.lat), parseFloat(b.lon), MH_CENTER.lat, MH_CENTER.lon);
                    return da <= db_ ? a : b;
                });

                const lat = parseFloat(best.lat);
                const lon = parseFloat(best.lon);
                console.log(`[Geocode]   ✓ matched via "${query}"`);
                console.log(`[Geocode]     → ${best.display_name}`);
                console.log(`[Geocode]     → lat: ${lat}, lon: ${lon}  (source: OpenStreetMap/Nominatim)`);
                return { lat, lon };
            }
        } catch (err) {
            console.warn(`[Geocode]   ✗ network error on "${query}":`, err);
        }

        // Nominatim ToS: max 1 request per second
        await new Promise(r => setTimeout(r, 1100));
    }

    console.warn(`[Geocode] All variants exhausted for "${trailName}" — no coordinates found.`);
    return null;
}

async function initDb() {
    db = await open({
        filename: './trekking_ally.db',
        driver: sqlite3.Database
    });

    await db.exec(`
        CREATE TABLE IF NOT EXISTS users (
            id TEXT PRIMARY KEY,
            email TEXT UNIQUE,
            password_hash TEXT,
            fitness_level TEXT DEFAULT 'intermediate',
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS trails (
            id TEXT PRIMARY KEY,
            name TEXT,
            base_distance_km REAL,
            base_elevation_gain_m REAL,
            latitude REAL,
            longitude REAL,
            gpx_url TEXT
        );

        CREATE TABLE IF NOT EXISTS planned_treks (
            id TEXT PRIMARY KEY,
            user_id TEXT,
            trail_id TEXT,
            season TEXT,
            fitness_level TEXT,
            group_size INTEGER DEFAULT 1,
            estimated_time_minutes INTEGER,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY(user_id) REFERENCES users(id),
            FOREIGN KEY(trail_id) REFERENCES trails(id)
        );

        CREATE TABLE IF NOT EXISTS hazard_pins (
            id TEXT PRIMARY KEY,
            user_id TEXT,
            trail_id TEXT,
            latitude REAL,
            longitude REAL,
            hazard_category TEXT,
            description TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
    `);

    // -----------------------------------------------------------------------
    // Migrations — run BEFORE seeding so columns exist when INSERT fires
    // -----------------------------------------------------------------------
    try { await db.exec(`ALTER TABLE trails ADD COLUMN latitude REAL`); } catch(e){}
    try { await db.exec(`ALTER TABLE trails ADD COLUMN longitude REAL`); } catch(e){}
    try { await db.exec(`ALTER TABLE trails ADD COLUMN gpx_url TEXT`); } catch(e){}

    // -----------------------------------------------------------------------
    // Seed trails only if the table is empty
    // -----------------------------------------------------------------------
    const count = await db.get(`SELECT COUNT(*) as n FROM trails`);
    if (count.n === 0) {
        const trails = [
            { name: 'Rajmachi Trek', distance: 25, elevation: 600 },
            { name: 'Harishchandragad Trek', distance: 14, elevation: 1200 },
            { name: 'Kalsubai Peak Trek', distance: 12, elevation: 1646 },
            { name: 'Torna Fort Trek', distance: 16, elevation: 1403 },
            { name: 'Lohagad Fort Trek', distance: 10, elevation: 1033 },
            { name: 'Sinhagad Fort Trek', distance: 8, elevation: 1165 },
            { name: 'Kothaligad Fort Trek', distance: 12, elevation: 950 },
            { name: 'Bhimashankar Trek', distance: 18, elevation: 1060 },
        ];
        for (const t of trails) {
            await db.run(`INSERT INTO trails (id, name, base_distance_km, base_elevation_gain_m) VALUES (?, ?, ?, ?)`,
                [uuidv4(), t.name, t.distance, t.elevation]);
        }
        console.log('[DB] Seeded trails table.');
    }

    // -----------------------------------------------------------------------
    // Auto-geocode any trails missing coordinates
    // -----------------------------------------------------------------------
    const trailsToGeocode = await db.all(
        `SELECT id, name FROM trails WHERE latitude IS NULL OR longitude IS NULL`
    );

    if (trailsToGeocode.length === 0) {
        console.log('[Geocode] All trails already have coordinates — skipping.');
    }

    for (const trail of trailsToGeocode) {
        const coords = await geocodeTrailFromOSM(trail.name);
        if (coords) {
            await db.run(
                `UPDATE trails SET latitude = ?, longitude = ? WHERE id = ?`,
                [coords.lat, coords.lon, trail.id]
            );
            console.log(`[DB] Saved coordinates for "${trail.name}"`);
        } else {
            console.warn(`[DB] Could not geocode "${trail.name}" — map will be unavailable.`);
        }
    }
}

const authenticate = (req: any, res: Response, next: NextFunction) => {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) return res.status(401).json({ error: 'Unauthorized' });
    jwt.verify(token, JWT_SECRET, (err: any, decoded: any) => {
        if (err) return res.status(403).json({ error: 'Invalid token' });
        req.user = decoded;
        next();
    });
};

app.post('/api/v1/auth/signup', async (req: Request, res: Response) => {
    const { email, password, fitness_level } = req.body;
    try {
        const hashedPassword = await bcrypt.hash(password, 10);
        await db.run('INSERT INTO users (id, email, password_hash, fitness_level) VALUES (?, ?, ?, ?)',
            [uuidv4(), email, hashedPassword, fitness_level || 'intermediate']);
        res.status(201).json({ message: 'User created' });
    } catch (e) { res.status(400).json({ error: 'User already exists' }); }
});

app.post('/api/v1/auth/login', async (req: Request, res: Response) => {
    const { email, password } = req.body;
    try {
        const user = await db.get('SELECT * FROM users WHERE email = ?', [email]);
        if (user && await bcrypt.compare(password, user.password_hash)) {
            const token = jwt.sign({ id: user.id, email: user.email }, JWT_SECRET, { expiresIn: '24h' });
            res.json({ token, user: { id: user.id, email: user.email, fitness_level: user.fitness_level } });
        } else { res.status(401).json({ error: 'Invalid credentials' }); }
    } catch (e) { res.status(500).json({ error: 'Login failed' }); }
});

app.get('/api/v1/trails', async (_req: Request, res: Response) => {
    const trails = await db.all('SELECT * FROM trails');
    res.json(trails);
});

app.get('/api/v1/hazards/all', async (_req: Request, res: Response) => {
    const hazards = await db.all(`SELECT * FROM hazard_pins ORDER BY created_at DESC`);
    res.json(hazards);
});

app.get('/api/v1/user/history', authenticate, async (req: any, res: Response) => {
    const treks = await db.all(`SELECT pt.*, t.name as trail_name FROM planned_treks pt JOIN trails t ON pt.trail_id = t.id WHERE pt.user_id = ? ORDER BY pt.created_at DESC`, [req.user.id]);
    const hazards = await db.all(`SELECT hp.*, t.name as trail_name FROM hazard_pins hp LEFT JOIN trails t ON hp.trail_id = t.id WHERE hp.user_id = ? ORDER BY hp.created_at DESC`, [req.user.id]);
    res.json({ treks, hazards });
});

app.post('/api/v1/treks/plan', authenticate, async (req: any, res: Response) => {
    const { trail_id, season, fitness_level, group_size } = req.body;
    const trail = await db.get('SELECT * FROM trails WHERE id = ?', [trail_id]);
    if (!trail) return res.status(404).json({ error: 'Trail not found' });

    const gSize = Math.min(Math.max(parseInt(group_size) || 1, 1), 20);
    let baseTime = (trail.base_distance_km * 20) + (trail.base_elevation_gain_m / 100 * 15);
    if (fitness_level === 'beginner') baseTime *= 1.4;
    if (fitness_level === 'advanced') baseTime *= 0.8;
    if (season === 'monsoon') baseTime *= 1.3;
    if (gSize > 5) baseTime *= 1.1;

    const est_mins = Math.round(baseTime);
    const est_hrs = parseFloat((est_mins / 60).toFixed(1));

    const plan = {
        trail_name: trail.name,
        group_size: gSize,
        estimated_time_hours: est_hrs,
        difficulty_level: trail.base_elevation_gain_m > 800 ? 'Hard' : 'Moderate',
        hydration_recommendation_liters: (est_hrs * 0.5 * gSize).toFixed(1),
        food_recommendation: `High-energy snacks and electrolytes for ${gSize} pax`,
        clothing_recommendation: season === 'monsoon' ? "Raincoat & waterproof shoes" : "Breathable activewear & sturdy boots",
        rest_strategy: fitness_level === 'beginner' ? "10 min break every 45 mins" : "15 min break every 90 mins"
    };

    await db.run(`INSERT INTO planned_treks (id, user_id, trail_id, season, fitness_level, group_size, estimated_time_minutes) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [uuidv4(), req.user.id, trail_id, season, fitness_level, gSize, est_mins]
    );
    res.json(plan);
});

app.post('/api/v1/hazards', authenticate, async (req: any, res: Response) => {
    const { trail_id, latitude, longitude, hazard_category, description } = req.body;
    try {
        await db.run(`INSERT INTO hazard_pins (id, user_id, trail_id, latitude, longitude, hazard_category, description) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [uuidv4(), req.user.id, trail_id || null, parseFloat(latitude), parseFloat(longitude), hazard_category, description]
        );
        res.status(201).json({ message: 'Hazard reported' });
    } catch (e) { res.status(500).json({ error: 'Failed' }); }
});

// ---------------------------------------------------------------------------
// Admin endpoints — protected by x-admin-secret header.
// Use to manage trails without touching the DB file directly.
// Header: x-admin-secret: trekking-ally-admin-9999
// ---------------------------------------------------------------------------
const ADMIN_SECRET = 'trekking-ally-admin-9999';
const adminAuth = (req: Request, res: Response, next: NextFunction) => {
    if (req.headers['x-admin-secret'] !== ADMIN_SECRET) return res.status(403).json({ error: 'Forbidden' });
    next();
};

// List all trails with current coordinates
app.get('/api/admin/trails', adminAuth, async (_req: Request, res: Response) => {
    res.json(await db.all('SELECT * FROM trails'));
});

// Add a new trail — coordinates auto-geocoded from OSM
// Body: { name, base_distance_km, base_elevation_gain_m }
app.post('/api/admin/trails', adminAuth, async (req: Request, res: Response) => {
    const { name, base_distance_km, base_elevation_gain_m } = req.body;
    if (!name || !base_distance_km || !base_elevation_gain_m)
        return res.status(400).json({ error: 'name, base_distance_km and base_elevation_gain_m are required' });
    const id = uuidv4();
    await db.run(`INSERT INTO trails (id, name, base_distance_km, base_elevation_gain_m) VALUES (?, ?, ?, ?)`,
        [id, name, parseFloat(base_distance_km), parseFloat(base_elevation_gain_m)]);
    const coords = await geocodeTrailFromOSM(name);
    if (coords) {
        await db.run(`UPDATE trails SET latitude = ?, longitude = ? WHERE id = ?`, [coords.lat, coords.lon, id]);
        return res.status(201).json({ message: 'Trail added and geocoded', id, name, ...coords });
    }
    res.status(201).json({ message: 'Trail added — geocoding failed, set coordinates manually', id, name });
});

// Manually override coordinates for a trail
// Body: { latitude, longitude }
app.patch('/api/admin/trails/:id/coords', adminAuth, async (req: Request, res: Response) => {
    const { latitude, longitude } = req.body;
    if (!latitude || !longitude) return res.status(400).json({ error: 'latitude and longitude required' });
    await db.run(`UPDATE trails SET latitude = ?, longitude = ? WHERE id = ?`,
        [parseFloat(latitude), parseFloat(longitude), req.params.id]);
    res.json({ message: 'Coordinates updated' });
});

// Force re-fetch coordinates from OSM for one trail
app.post('/api/admin/trails/:id/regeocode', adminAuth, async (req: Request, res: Response) => {
    const trail = await db.get('SELECT * FROM trails WHERE id = ?', [req.params.id]);
    if (!trail) return res.status(404).json({ error: 'Trail not found' });
    const coords = await geocodeTrailFromOSM(trail.name);
    if (!coords) return res.status(502).json({ error: 'Geocoding failed — Nominatim returned no results' });
    await db.run(`UPDATE trails SET latitude = ?, longitude = ? WHERE id = ?`, [coords.lat, coords.lon, trail.id]);
    res.json({ message: 'Re-geocoded successfully', trail: trail.name, ...coords });
});

initDb().then(() => {
    app.listen(PORT, () => console.log(`Backend running at http://localhost:${PORT}`));
});