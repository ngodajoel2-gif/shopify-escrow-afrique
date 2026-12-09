require('dotenv').config();
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { Pool } = require('pg');

const app = express();
app.use(cors());

app.use(express.json({
    limit: '15mb',
    verify: (req, res, buf) => {
        req.rawBody = buf;
    }
}));

const UPLOAD_DIR = path.join(__dirname, 'public', 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

app.use(express.static('public'));

const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname || '').toLowerCase().replace(/[^a-z0-9.]/g, '');
        const safeExt = ext || '.jpg';
        cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${safeExt}`);
    }
});

const upload = multer({
    storage,
    limits: { fileSize: 25 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        if (!file.mimetype.startsWith('image/')) {
            return cb(new Error('Seuls les fichiers image sont autorisés pour l’upload.'));
        }
        cb(null, true);
    }
});

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

const PAYOUT_CURRENCY = 'TRX';
const FAUCETPAY_REFERRAL_URL = 'https://faucetpay.io/r/10366524';
const APP_BASE = (process.env.APP_BASE_URL || 'https://jngoda.store').replace(/\/$/, '');

const CAD_RATES = {
    CAD: 1, USD: 0.72, EUR: 0.67, GBP: 0.57, CHF: 0.63, JPY: 110, CNY: 5.2, INR: 60.5,
    AUD: 1.1, NZD: 1.2, BRL: 4.1, MXN: 14.5, ARS: 720, CLP: 690, COP: 3000, PEN: 2.7,
    XOF: 440, XAF: 440, NGN: 1150, GHS: 11.5, KES: 93, ZAR: 13.2, MAD: 7.2, DZD: 97,
    TND: 2.25, EGP: 35.5, UGX: 2650, TZS: 1900, RWF: 960, ETB: 88, CDF: 2000, BWP: 9.8,
    MUR: 33.5, AED: 2.65, SAR: 2.7, QAR: 2.62, KWD: 0.22, BHD: 0.27, OMR: 0.28, JOD: 0.51,
    TRY: 25, PLN: 2.9, SEK: 7.6, NOK: 7.8, DKK: 5.0, CZK: 16.8, HUF: 265, RON: 3.3,
    THB: 25.5, VND: 18200, IDR: 11400, MYR: 3.2, PHP: 41.5, KRW: 990, SGD: 0.97, HKD: 5.6
};

function convertCurrency(amount, fromCurr = 'CAD', toCurr = 'CAD') {
    const val = Number(amount || 0);
    const from = String(fromCurr || 'CAD').toUpperCase();
    const to = String(toCurr || 'CAD').toUpperCase();
    if (from === to) return val;
    const fromRate = CAD_RATES[from] || 1;
    const toRate = CAD_RATES[to] || 1;
    return (val / fromRate) * toRate;
}

function slugifyShopName(name, id) {
    const base = String(name || 'boutique')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'boutique';
    return id ? `${base}-${id}` : base;
}

function calculatePlatformFeeAndNet(grossAmount, currency = 'CAD') {
    const gross = Number(grossAmount || 0);
    if (gross <= 0) {
        return { commissionAmount: 0, netPayoutAmount: 0 };
    }
    const pctFee = gross * 0.20;
    const rate = CAD_RATES[String(currency || 'CAD').toUpperCase()] || 1;
    const fixedFeeConverted = 0.40 * rate;
    const commissionAmount = Number((pctFee + fixedFeeConverted).toFixed(4));
    const netPayoutAmount = Number(Math.max(0, gross - commissionAmount).toFixed(4));
    return { commissionAmount, netPayoutAmount };
}

async function verifyFaucetPayAddress(address) {
    const cleanAddr = String(address || '').trim();
    if (!cleanAddr) {
        return { valid: false, message: 'Veuillez saisir votre adresse FaucetPay (cryptomonnaie).' };
    }

    if (!process.env.FAUCETPAY_API_KEY) {
        return {
            valid: true,
            warning: 'Vérification automatique FaucetPay indisponible côté serveur en mode test.'
        };
    }

    try {
        const params = new URLSearchParams();
        params.append('api_key', process.env.FAUCETPAY_API_KEY);
        params.append('address', cleanAddr);
        params.append('currency', PAYOUT_CURRENCY);

        const res = await axios.post('https://faucetpay.io/api/v1/checkaddress', params.toString(), {
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            timeout: 10000
        });

        if (res.data && (res.data.status === 200 || res.data.valid === true)) {
            return { valid: true };
        }

        return {
            valid: false,
            message: `Adresse FaucetPay (cryptomonnaie) non reconnue (${res.data?.message || 'adresse invalide'}). Veuillez saisir une adresse FaucetPay valide ou créer un compte gratuitement via ${FAUCETPAY_REFERRAL_URL}.`
        };
    } catch (err) {
        return {
            valid: false,
            message: `Impossible de vérifier l'adresse FaucetPay (cryptomonnaie) pour le moment. Vérifiez votre adresse ou créez un compte via ${FAUCETPAY_REFERRAL_URL}.`
        };
    }
}

async function initDatabase() {
    const client = await pool.connect();
    try {
        await client.query(`
            CREATE TABLE IF NOT EXISTS shop_settings (
                shop_domain VARCHAR(255) PRIMARY KEY,
                access_token TEXT NOT NULL,
                refresh_token TEXT,
                expires_at TIMESTAMP,
                updated_at TIMESTAMP DEFAULT NOW()
            );

            ALTER TABLE shop_settings ADD COLUMN IF NOT EXISTS refresh_token TEXT;
            ALTER TABLE shop_settings ADD COLUMN IF NOT EXISTS expires_at TIMESTAMP;

            CREATE TABLE IF NOT EXISTS vendors (
                id SERIAL PRIMARY KEY,
                email VARCHAR(255) UNIQUE NOT NULL,
                shop_name VARCHAR(255) NOT NULL,
                shop_slug VARCHAR(255) UNIQUE,
                country_code VARCHAR(10) NOT NULL,
                preferred_lang VARCHAR(12) DEFAULT 'fr',
                preferred_currency VARCHAR(12) DEFAULT 'CAD',
                payment_method VARCHAR(50) DEFAULT 'FAUCETPAY',
                payout_account VARCHAR(255) NOT NULL,
                faucetpay_email VARCHAR(255),
                balance NUMERIC(12,4) DEFAULT 0.0000,
                currency VARCHAR(10) DEFAULT 'TRX',
                commission_rate NUMERIC(5,2) DEFAULT 20.00,
                legal_policy TEXT DEFAULT '',
                legal_pages TEXT DEFAULT '',
                created_at TIMESTAMP DEFAULT NOW()
            );

            ALTER TABLE vendors ADD COLUMN IF NOT EXISTS shop_slug VARCHAR(255);
            ALTER TABLE vendors ADD COLUMN IF NOT EXISTS preferred_lang VARCHAR(12) DEFAULT 'fr';
            ALTER TABLE vendors ADD COLUMN IF NOT EXISTS preferred_currency VARCHAR(12) DEFAULT 'CAD';
            ALTER TABLE vendors ADD COLUMN IF NOT EXISTS faucetpay_email VARCHAR(255);
            ALTER TABLE vendors ADD COLUMN IF NOT EXISTS balance NUMERIC(12,4) DEFAULT 0.0000;
            ALTER TABLE vendors ADD COLUMN IF NOT EXISTS legal_policy TEXT DEFAULT '';
            ALTER TABLE vendors ADD COLUMN IF NOT EXISTS legal_pages TEXT DEFAULT '';

            CREATE TABLE IF NOT EXISTS products (
                id SERIAL PRIMARY KEY,
                vendor_id INTEGER REFERENCES vendors(id) ON DELETE CASCADE,
                title VARCHAR(255) NOT NULL,
                description TEXT DEFAULT '',
                category VARCHAR(100) DEFAULT 'Produit Numerique',
                price NUMERIC(12,2) NOT NULL,
                price_currency VARCHAR(12) DEFAULT 'CAD',
                file_url TEXT NOT NULL,
                images JSONB DEFAULT '[]'::jsonb,
                video_url TEXT DEFAULT '',
                shopify_product_id VARCHAR(100),
                shopify_variant_id VARCHAR(100),
                shopify_handle VARCHAR(255),
                status VARCHAR(30) DEFAULT 'ACTIVE',
                created_at TIMESTAMP DEFAULT NOW(),
                updated_at TIMESTAMP DEFAULT NOW()
            );

            ALTER TABLE products ADD COLUMN IF NOT EXISTS description TEXT DEFAULT '';
            ALTER TABLE products ADD COLUMN IF NOT EXISTS category VARCHAR(100) DEFAULT 'Produit Numerique';
            ALTER TABLE products ADD COLUMN IF NOT EXISTS price_currency VARCHAR(12) DEFAULT 'CAD';
            ALTER TABLE products ADD COLUMN IF NOT EXISTS images JSONB DEFAULT '[]'::jsonb;
            ALTER TABLE products ADD COLUMN IF NOT EXISTS video_url TEXT DEFAULT '';
            ALTER TABLE products ADD COLUMN IF NOT EXISTS shopify_handle VARCHAR(255);
            ALTER TABLE products ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT NOW();

            CREATE TABLE IF NOT EXISTS storefront_visits (
                id SERIAL PRIMARY KEY,
                vendor_id INTEGER REFERENCES vendors(id) ON DELETE CASCADE,
                visitor_key VARCHAR(128),
                created_at TIMESTAMP DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS escrow_orders (
                id SERIAL PRIMARY KEY,
                shopify_order_id VARCHAR(100) UNIQUE NOT NULL,
                product_id INTEGER REFERENCES products(id),
                vendor_id INTEGER REFERENCES vendors(id),
                customer_email VARCHAR(255) NOT NULL,
                gross_amount NUMERIC(12,4) NOT NULL,
                commission_amount NUMERIC(12,4) NOT NULL,
                net_payout_amount NUMERIC(12,4) NOT NULL,
                download_token VARCHAR(128) UNIQUE NOT NULL,
                status VARCHAR(30) DEFAULT 'PENDING_VALIDATION',
                validation_deadline TIMESTAMP NOT NULL,
                validated_at TIMESTAMP,
                payout_reference VARCHAR(255),
                created_at TIMESTAMP DEFAULT NOW()
            );

            ALTER TABLE escrow_orders ADD COLUMN IF NOT EXISTS validated_at TIMESTAMP;
            ALTER TABLE escrow_orders ADD COLUMN IF NOT EXISTS payout_reference VARCHAR(255);
        `);

        const missingSlugs = await client.query('SELECT id, shop_name FROM vendors WHERE shop_slug IS NULL OR shop_slug = \'\'');
        for (const v of missingSlugs.rows) {
            await client.query('UPDATE vendors SET shop_slug = $1 WHERE id = $2', [slugifyShopName(v.shop_name, v.id), v.id]);
        }

        console.log('Tables PostgreSQL pretes.');
    } finally {
        client.release();
    }
}

async function saveTokenData(shop, data) {
    const accessToken = data.access_token;
    const refreshToken = data.refresh_token || null;
    const expiresAt = data.expires_in
        ? new Date(Date.now() + Number(data.expires_in) * 1000)
        : null;

    await pool.query(
        `INSERT INTO shop_settings (shop_domain, access_token, refresh_token, expires_at, updated_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (shop_domain) DO UPDATE SET
            access_token = EXCLUDED.access_token,
            refresh_token = COALESCE(EXCLUDED.refresh_token, shop_settings.refresh_token),
            expires_at = EXCLUDED.expires_at,
            updated_at = NOW()`,
        [shop, accessToken, refreshToken, expiresAt]
    );

    return accessToken;
}

async function refreshShopifyToken(shop, refreshToken) {
    if (!refreshToken) return null;
    const res = await axios.post(`https://${shop}/admin/oauth/access_token`, {
        client_id: process.env.SHOPIFY_CLIENT_ID,
        client_secret: process.env.SHOPIFY_CLIENT_SECRET,
        grant_type: 'refresh_token',
        refresh_token: refreshToken
    });
    return saveTokenData(shop, res.data);
}

async function requestClientCredentialsToken(shop) {
    const params = new URLSearchParams();
    params.append('client_id', process.env.SHOPIFY_CLIENT_ID);
    params.append('client_secret', process.env.SHOPIFY_CLIENT_SECRET);
    params.append('grant_type', 'client_credentials');

    const res = await axios.post(`https://${shop}/admin/oauth/access_token`, params.toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
    });

    if (res.data?.access_token) {
        return await saveTokenData(shop, res.data);
    }
    return null;
}

async function getShopifyToken() {
    const shop = process.env.SHOPIFY_STORE_DOMAIN;
    const res = await pool.query(
        'SELECT access_token, refresh_token, expires_at FROM shop_settings WHERE shop_domain = $1',
        [shop]
    );
    const row = res.rows[0];

    if (row?.access_token) {
        const isExpired = row.expires_at && new Date(row.expires_at).getTime() <= Date.now() + 60000;
        if (!isExpired) {
            return row.access_token;
        }
        if (row.refresh_token) {
            return await refreshShopifyToken(shop, row.refresh_token);
        }
    }

    try {
        return await requestClientCredentialsToken(shop);
    } catch (err) {
        console.warn('Token client_credentials indisponible :', err.response?.data || err.message);
        return row?.access_token || null;
    }
}

async function shopifyRequest(method, endpoint, data = null) {
    const shop = process.env.SHOPIFY_STORE_DOMAIN;
    let token = await getShopifyToken();
    if (!token) {
        throw new Error('Boutique non connectée. Ouvrez /auth d’abord.');
    }

    const url = `https://${shop}/admin/api/2026-10/${endpoint}`;

    try {
        return await axios({
            method,
            url,
            data,
            headers: {
                'X-Shopify-Access-Token': token,
                'Content-Type': 'application/json'
            }
        });
    } catch (apiErr) {
        if (apiErr.response?.status === 401 || JSON.stringify(apiErr.response?.data || '').includes('Non-expiring')) {
            const rowRes = await pool.query(
                'SELECT refresh_token FROM shop_settings WHERE shop_domain = $1',
                [shop]
            );
            token = await refreshShopifyToken(shop, rowRes.rows[0]?.refresh_token);
            if (!token) {
                token = await requestClientCredentialsToken(shop);
            }
            if (token) {
                return await axios({
                    method,
                    url,
                    data,
                    headers: {
                        'X-Shopify-Access-Token': token,
                        'Content-Type': 'application/json'
                    }
                });
            }
        }
        throw apiErr;
    }
}

function toAbsoluteUrl(maybeUrl) {
    const val = String(maybeUrl || '').trim();
    if (!val) return '';
    if (val.startsWith('http://') || val.startsWith('https://')) return val;
    if (val.startsWith('/')) return `${APP_BASE}${val}`;
    return '';
}

function buildProductHtml(description, shopName, videoUrl) {
    const safeDesc = (description || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/\n/g, '<br>');

    let videoBlock = '';
    const cleanVideo = toAbsoluteUrl(videoUrl);
    if (cleanVideo) {
        const safeAttrVideo = cleanVideo.replace(/"/g, '&quot;');
        if (cleanVideo.includes('youtube.com/watch?v=')) {
            const videoId = cleanVideo.split('v=')[1]?.split('&')[0];
            if (videoId) {
                videoBlock = `<div style="margin:18px 0;"><iframe width="100%" height="360" src="https://www.youtube.com/embed/${videoId}" frameborder="0" allowfullscreen></iframe></div>`;
            }
        } else if (cleanVideo.includes('youtu.be/')) {
            const videoId = cleanVideo.split('youtu.be/')[1]?.split('?')[0];
            if (videoId) {
                videoBlock = `<div style="margin:18px 0;"><iframe width="100%" height="360" src="https://www.youtube.com/embed/${videoId}" frameborder="0" allowfullscreen></iframe></div>`;
            }
        } else {
            videoBlock = `<div style="margin:18px 0;"><video controls playsinline style="width:100%;max-height:420px;border-radius:8px;" src="${safeAttrVideo}"></video></div>`;
        }
    }

    return `
        <div>
            <p>${safeDesc || 'Produit numérique téléchargeable immédiatement après commande.'}</p>
            ${videoBlock}
            <p style="margin-top:16px;padding:10px;background:#f3f4f6;border-radius:6px;">
                <strong>Créateur :</strong> ${shopName} &bull; <strong>Produit numérique &bull; Paiement en 24h ou moins</strong>
            </p>
        </div>
    `;
}

function sanitizeMediaInputs(imagesInput, videoInput) {
    const rawImages = Array.isArray(imagesInput) ? imagesInput : [];
    const cleanImages = rawImages
        .map(u => toAbsoluteUrl(u))
        .filter(Boolean)
        .slice(0, 4);

    const cleanVideo = toAbsoluteUrl(videoInput);
    return { cleanImages, cleanVideo };
}

async function getTrxPriceInUsd() {
    try {
        const res = await axios.get('https://api.coingecko.com/api/v3/simple/price', {
            params: { ids: 'tron', vs_currencies: 'usd' },
            timeout: 8000
        });
        const price = Number(res.data?.tron?.usd || 0);
        if (price > 0) return price;
    } catch (err) {
        console.warn('Cours TRX CoinGecko indisponible, repli :', err.message);
    }
    return 0.27;
}

async function toFaucetPayTrxUnits(amount, sourceCurrency = 'CAD') {
    const num = Number(amount || 0);
    if (num <= 0) return 0;

    const amountInUsd = convertCurrency(num, sourceCurrency || 'CAD', 'USD');
    const trxPriceUsd = await getTrxPriceInUsd();
    const trxQuantity = amountInUsd / trxPriceUsd;

    const scaled = Math.round(trxQuantity * 100000000);
    return Math.max(1, scaled);
}

async function sendFaucetPayPayout(order, vendor) {
    const netAmount = Number(order.net_payout_amount || 0);
    if (netAmount <= 0) {
        return `TEST-ZERO-AMOUNT-${Date.now()}`;
    }

    const recipient = (vendor.faucetpay_email || vendor.payout_account || '').trim();
    const sourceCurr = order.price_currency || vendor.preferred_currency || 'CAD';
    const fpAmount = await toFaucetPayTrxUnits(netAmount, sourceCurr);

    if (!process.env.FAUCETPAY_API_KEY) {
        throw new Error('FAUCETPAY_API_KEY manquant');
    }

    const formData = new URLSearchParams();
    formData.append('api_key', process.env.FAUCETPAY_API_KEY);
    formData.append('amount', String(fpAmount));
    formData.append('to', recipient);
    formData.append('currency', PAYOUT_CURRENCY);

    const response = await axios.post('https://faucetpay.io/api/v1/send', formData.toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
    });

    if (response.data && response.data.status === 200) {
        return response.data.payout_id || response.data.txid || `FP-TRX-${Date.now()}`;
    }

    throw new Error(response.data?.message || 'Échec du transfert FaucetPay (cryptomonnaie)');
}

async function approveAndPayOrder(orderId, autoApproved = false) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const orderRes = await client.query(
            `SELECT e.*, p.price_currency, v.faucetpay_email, v.payout_account, v.preferred_currency, v.balance
             FROM escrow_orders e
             LEFT JOIN products p ON e.product_id = p.id
             JOIN vendors v ON e.vendor_id = v.id
             WHERE e.id = $1 FOR UPDATE OF e`,
            [orderId]
        );

        if (orderRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return { ok: false, error: 'Commande introuvable' };
        }

        const order = orderRes.rows[0];

        if (order.status === 'PAID_FAUCETPAY' || order.status === 'APPROVED_CREDITED') {
            await client.query('COMMIT');
            return { ok: true, alreadyPaid: true, order };
        }

        const netAmount = Number(order.net_payout_amount || 0);

        if (netAmount > 0) {
            await client.query(
                'UPDATE vendors SET balance = COALESCE(balance, 0) + $1 WHERE id = $2',
                [netAmount, order.vendor_id]
            );
        }

        await client.query(
            `UPDATE escrow_orders
             SET status = 'APPROVED_CREDITED', validated_at = COALESCE(validated_at, NOW())
             WHERE id = $1`,
            [order.id]
        );

        await client.query('COMMIT');

        if (netAmount <= 0) {
            const testRef = `TEST-0USD-${Date.now()}`;
            await pool.query(
                `UPDATE escrow_orders
                 SET status = 'PAID_FAUCETPAY', payout_reference = $1
                 WHERE id = $2`,
                [testRef, order.id]
            );
            return { ok: true, paid: true, payoutRef: testRef, message: 'Commande test approuvée (montant 0,00 $).' };
        }

        try {
            const payoutRef = await sendFaucetPayPayout(order, order);

            await pool.query(
                `UPDATE escrow_orders
                 SET status = 'PAID_FAUCETPAY', payout_reference = $1
                 WHERE id = $2`,
                [payoutRef, order.id]
            );

            await pool.query(
                'UPDATE vendors SET balance = GREATEST(0, COALESCE(balance, 0) - $1) WHERE id = $2',
                [netAmount, order.vendor_id]
            );

            console.log(`Commande ${order.shopify_order_id} (${autoApproved ? 'AUTO 24h' : 'MANUEL'}) payée sur FaucetPay en TRX : ${payoutRef}`);
            return { ok: true, paid: true, payoutRef, message: 'Commande approuvée et paiement libéré.' };
        } catch (payoutErr) {
            console.error(`Solde crédité mais envoi FaucetPay en attente pour commande ${order.id} :`, payoutErr.message);
            await pool.query(
                `UPDATE escrow_orders
                 SET status = 'PAYOUT_FAILED', payout_reference = $1
                 WHERE id = $2`,
                [payoutErr.message.slice(0, 250), order.id]
            );
            return { ok: true, credited: true, payoutError: payoutErr.message, message: 'Commande approuvée (solde vendeur crédité).' };
        }
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}

async function disputeEscrowOrder(orderId) {
    const res = await pool.query(
        `UPDATE escrow_orders
         SET status = CASE WHEN status = 'PENDING_VALIDATION' THEN 'DISPUTED' ELSE status END,
             validated_at = COALESCE(validated_at, NOW())
         WHERE id = $1
         RETURNING *`,
        [orderId]
    );
    return res.rows[0] || null;
}

app.post('/api/upload', upload.array('images', 4), (req, res) => {
    try {
        const uploadedImages = (req.files || []).slice(0, 4).map(f => `${APP_BASE}/uploads/${f.filename}`);
        res.json({ images: uploadedImages });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

app.post('/api/checkout/prepare', async (req, res) => {
    try {
        const items = Array.isArray(req.body?.items) ? req.body.items : [];
        for (const item of items) {
            const variantId = Number(item.shopify_variant_id);
            const checkoutPrice = Number(item.checkout_price);
            if (variantId && Number.isFinite(checkoutPrice) && checkoutPrice > 0) {
                try {
                    await shopifyRequest('PUT', `variants/${variantId}.json`, {
                        variant: {
                            id: variantId,
                            price: checkoutPrice.toFixed(2)
                        }
                    });
                } catch (syncErr) {
                    console.warn(`Sync variant ${variantId} ignorée :`, syncErr.response?.data || syncErr.message);
                }
            }
        }
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/auth', (req, res) => {
    const shop = req.query.shop || process.env.SHOPIFY_STORE_DOMAIN;
    const scopes = 'write_products,read_products,read_orders';
    const redirectUri = `${APP_BASE}/auth/callback`;
    const installUrl = `https://${shop}/admin/oauth/authorize?client_id=${process.env.SHOPIFY_CLIENT_ID}&scope=${scopes}&redirect_uri=${encodeURIComponent(redirectUri)}`;
    res.redirect(installUrl);
});

app.get('/auth/callback', async (req, res) => {
    try {
        const { shop, code } = req.query;
        if (!shop || !code) return res.status(400).send('Parametres shop ou code manquants.');

        const tokenRes = await axios.post(`https://${shop}/admin/oauth/access_token`, {
            client_id: process.env.SHOPIFY_CLIENT_ID,
            client_secret: process.env.SHOPIFY_CLIENT_SECRET,
            code: code,
            expires_in: 1
        });

        await saveTokenData(shop, tokenRes.data);

        res.send(`<h1>Application connectee avec succes a ${shop} !</h1><p><a href="/vendeur.html">Aller au Portail Vendeur</a></p>`);
    } catch (err) {
        console.error('Erreur OAuth :', err.response?.data || err.message);
        res.status(500).send('Erreur lors de la connexion : ' + JSON.stringify(err.response?.data || err.message));
    }
});

app.post('/api/vendors/login', async (req, res) => {
    try {
        const cleanEmail = String(req.body?.email || '').trim().toLowerCase();
        if (!cleanEmail) {
            return res.status(400).json({ error: 'Veuillez renseigner votre adresse email.' });
        }

        const result = await pool.query('SELECT * FROM vendors WHERE LOWER(email) = $1', [cleanEmail]);
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Aucun compte trouvé avec cet email. Créez votre boutique ci-dessous.' });
        }

        let vendor = result.rows[0];
        if (!vendor.shop_slug) {
            const slug = slugifyShopName(vendor.shop_name, vendor.id);
            const upd = await pool.query('UPDATE vendors SET shop_slug = $1 WHERE id = $2 RETURNING *', [slug, vendor.id]);
            vendor = upd.rows[0];
        }

        res.json({
            vendor: {
                ...vendor,
                storefront_url: `${APP_BASE}/boutique/${vendor.shop_slug}`
            }
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/vendors', async (req, res) => {
    try {
        const {
            email,
            shop_name,
            country_code,
            payout_account,
            faucetpay_email,
            preferred_lang,
            preferred_currency
        } = req.body;

        const code = String(country_code || 'FR').toUpperCase().slice(0, 10);
        const fpEmail = String(faucetpay_email || payout_account || '').trim();
        const cleanEmail = String(email || '').trim().toLowerCase();
        const cleanShopName = String(shop_name || '').trim();
        const lang = String(preferred_lang || 'fr').toLowerCase().slice(0, 12);
        const curr = String(preferred_currency || 'CAD').toUpperCase().slice(0, 12);

        if (!cleanShopName || !cleanEmail) {
            return res.status(400).json({ error: 'Le nom de la boutique et l’email sont obligatoires.' });
        }

        const fpCheck = await verifyFaucetPayAddress(fpEmail);
        if (!fpCheck.valid) {
            return res.status(400).json({
                error: fpCheck.message,
                faucetpay_signup_url: FAUCETPAY_REFERRAL_URL
            });
        }

        const existingRes = await pool.query('SELECT id FROM vendors WHERE email = $1', [cleanEmail]);
        const targetId = existingRes.rows[0]?.id || null;
        const slug = slugifyShopName(cleanShopName, targetId);

        const result = await pool.query(
            `INSERT INTO vendors (email, shop_name, shop_slug, country_code, preferred_lang, preferred_currency, payment_method, payout_account, faucetpay_email, currency, commission_rate)
             VALUES ($1, $2, $3, $4, $5, $6, 'FAUCETPAY', $7, $7, 'TRX', 20.00)
             ON CONFLICT (email) DO UPDATE SET
                shop_name = EXCLUDED.shop_name,
                shop_slug = EXCLUDED.shop_slug,
                country_code = EXCLUDED.country_code,
                preferred_lang = EXCLUDED.preferred_lang,
                preferred_currency = EXCLUDED.preferred_currency,
                payment_method = 'FAUCETPAY',
                payout_account = EXCLUDED.payout_account,
                faucetpay_email = EXCLUDED.faucetpay_email,
                currency = 'TRX',
                commission_rate = 20.00
             RETURNING *`,
            [cleanEmail, cleanShopName, slug, code, lang, curr, fpEmail]
        );

        let vendor = result.rows[0];
        if (!vendor.shop_slug) {
            const finalSlug = slugifyShopName(vendor.shop_name, vendor.id);
            const upd = await pool.query('UPDATE vendors SET shop_slug = $1 WHERE id = $2 RETURNING *', [finalSlug, vendor.id]);
            vendor = upd.rows[0];
        }

        res.json({
            vendor: {
                ...vendor,
                storefront_url: `${APP_BASE}/boutique/${vendor.shop_slug}`
            },
            faucetpay_warning: fpCheck.warning || null
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/vendors/:id/legal', async (req, res) => {
    try {
        const vendorId = Number(req.params.id);
        const legalPolicy = String(req.body?.legal_policy || '').trim();
        const legalPages = String(req.body?.legal_pages || '').trim();

        const upd = await pool.query(
            `UPDATE vendors
             SET legal_policy = $1, legal_pages = $2
             WHERE id = $3
             RETURNING id, shop_name, shop_slug, legal_policy, legal_pages`,
            [legalPolicy, legalPages, vendorId]
        );

        if (upd.rows.length === 0) {
            return res.status(404).json({ error: 'Vendeur introuvable.' });
        }

        res.json({ vendor: upd.rows[0] });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.patch('/api/vendors/:id/preferences', async (req, res) => {
    try {
        const vendorId = Number(req.params.id);
        const lang = String(req.body?.preferred_lang || 'fr').toLowerCase().slice(0, 12);
        const curr = String(req.body?.preferred_currency || 'CAD').toUpperCase().slice(0, 12);

        const upd = await pool.query(
            `UPDATE vendors SET preferred_lang = $1, preferred_currency = $2
             WHERE id = $3 RETURNING id, preferred_lang, preferred_currency`,
            [lang, curr, vendorId]
        );
        if (upd.rows.length === 0) {
            return res.status(404).json({ error: 'Vendeur introuvable.' });
        }
        res.json({ preferences: upd.rows[0] });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/storefront/:identifier/visit', async (req, res) => {
    try {
        const ident = String(req.params.identifier || '').trim();
        const isNumeric = /^\d+$/.test(ident);
        const vendorRes = await pool.query(
            isNumeric
                ? 'SELECT id FROM vendors WHERE id = $1'
                : 'SELECT id FROM vendors WHERE shop_slug = $1',
            [isNumeric ? Number(ident) : ident]
        );
        if (vendorRes.rows.length === 0) {
            return res.status(404).json({ error: 'Boutique introuvable' });
        }
        const visitorKey = String(req.body?.visitor_key || '').slice(0, 128) || null;
        await pool.query(
            'INSERT INTO storefront_visits (vendor_id, visitor_key) VALUES ($1, $2)',
            [vendorRes.rows[0].id, visitorKey]
        );
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/storefront/:identifier/orders', async (req, res) => {
    try {
        const ident = String(req.params.identifier || '').trim();
        const isNumeric = /^\d+$/.test(ident);

        const vendorRes = await pool.query(
            isNumeric
                ? 'SELECT id, shop_name, shop_slug, preferred_currency FROM vendors WHERE id = $1'
                : 'SELECT id, shop_name, shop_slug, preferred_currency FROM vendors WHERE shop_slug = $1',
            [isNumeric ? Number(ident) : ident]
        );

        if (vendorRes.rows.length === 0) {
            return res.status(404).json({ error: 'Boutique vendeur introuvable.' });
        }

        const vendor = vendorRes.rows[0];
        const ordersRes = await pool.query(
            `SELECT e.id, e.shopify_order_id, e.product_id, e.vendor_id, e.customer_email,
                    e.gross_amount, e.commission_amount, e.net_payout_amount,
                    e.download_token, e.status, e.validation_deadline, e.validated_at,
                    e.payout_reference, e.created_at,
                    COALESCE(p.title, 'Produit Numérique') AS product_title,
                    COALESCE(p.price_currency, $2, 'CAD') AS currency
             FROM escrow_orders e
             LEFT JOIN products p ON e.product_id = p.id
             WHERE e.vendor_id = $1
             ORDER BY e.created_at DESC
             LIMIT 50`,
            [vendor.id, vendor.preferred_currency]
        );

        res.json({
            vendor: {
                id: vendor.id,
                shop_name: vendor.shop_name,
                shop_slug: vendor.shop_slug
            },
            orders: ordersRes.rows.map(o => ({
                ...o,
                order_number: String(o.shopify_order_id || '').split('-')[0],
                buyer_email: o.customer_email,
                amount_cad: Number(o.gross_amount || 0),
                download_url: `${APP_BASE}/download/${o.download_token}`
            }))
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/download/:token/decision', async (req, res) => {
    try {
        const token = String(req.params.token || '').trim();
        const action = String(req.body?.action || '').trim().toLowerCase();

        const orderRes = await pool.query(
            'SELECT id, status FROM escrow_orders WHERE download_token = $1',
            [token]
        );
        if (orderRes.rows.length === 0) {
            return res.status(404).json({ error: 'Commande introuvable.' });
        }

        const order = orderRes.rows[0];
        if (order.status !== 'PENDING_VALIDATION') {
            return res.status(400).json({ error: 'Cette commande a déjà été traitée.' });
        }

        if (action === 'approved' || action === 'approve') {
            const result = await approveAndPayOrder(order.id, false);
            return res.json({ ok: true, message: 'Commande approuvée.', ...result });
        }

        if (action === 'disputed' || action === 'dispute' || action === 'refused' || action === 'refuse') {
            await disputeEscrowOrder(order.id);
            return res.json({ ok: true, message: 'Commande refusée et mise en litige.' });
        }

        return res.status(400).json({ error: 'Action invalide.' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/storefront/:identifier', async (req, res) => {
    try {
        const ident = String(req.params.identifier || '').trim();
        const isNumeric = /^\d+$/.test(ident);

        const vendorRes = await pool.query(
            isNumeric
                ? 'SELECT id, shop_name, shop_slug, country_code, preferred_lang, preferred_currency, legal_policy, legal_pages FROM vendors WHERE id = $1'
                : 'SELECT id, shop_name, shop_slug, country_code, preferred_lang, preferred_currency, legal_policy, legal_pages FROM vendors WHERE shop_slug = $1',
            [isNumeric ? Number(ident) : ident]
        );

        if (vendorRes.rows.length === 0) {
            return res.status(404).json({ error: 'Boutique vendeur introuvable.' });
        }

        const vendor = vendorRes.rows[0];
        const prodRes = await pool.query(
            `SELECT id, vendor_id, title, description, category, price, price_currency, images, video_url, shopify_product_id, shopify_variant_id, shopify_handle, status, created_at
             FROM products
             WHERE vendor_id = $1 AND status = 'ACTIVE'
             ORDER BY created_at DESC`,
            [vendor.id]
        );

        const products = prodRes.rows.map(p => ({
            ...p,
            price_currency: p.price_currency || vendor.preferred_currency || 'CAD',
            images: Array.isArray(p.images) ? p.images : []
        }));

        res.json({
            vendor: {
                ...vendor,
                storefront_url: `${APP_BASE}/boutique/${vendor.shop_slug}`
            },
            checkout_domain: process.env.SHOPIFY_STORE_DOMAIN || '',
            products
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/order-validation', async (req, res) => {
    try {
        const rawOrderId = String(req.query.order_id || '').trim().replace(/^#/, '');
        if (!rawOrderId) {
            return res.status(400).json({ error: 'order_id requis.' });
        }

        const result = await pool.query(
            `SELECT e.id, e.shopify_order_id, e.download_token, e.status, e.gross_amount,
                    e.net_payout_amount, e.validation_deadline, e.validated_at, e.payout_reference,
                    COALESCE(p.title, 'Produit Numérique') AS product_title,
                    v.shop_name, v.shop_slug
             FROM escrow_orders e
             LEFT JOIN products p ON e.product_id = p.id
             LEFT JOIN vendors v ON e.vendor_id = v.id
             WHERE e.shopify_order_id = $1
                OR e.shopify_order_id LIKE $2
                OR e.download_token = $1
             ORDER BY e.id DESC LIMIT 1`,
            [rawOrderId, `${rawOrderId}-%`]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Commande introuvable.' });
        }

        const row = result.rows[0];
        res.json({
            order: {
                ...row,
                download_url: `${APP_BASE}/download/${row.download_token}`
            },
            download_url: `${APP_BASE}/download/${row.download_token}`
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/vendors/:id/dashboard', async (req, res) => {
    try {
        const vendorId = Number(req.params.id);
        const vendorRes = await pool.query('SELECT * FROM vendors WHERE id = $1', [vendorId]);
        if (vendorRes.rows.length === 0) {
            return res.status(404).json({ error: 'Vendeur introuvable.' });
        }
        const vendor = vendorRes.rows[0];
        const slug = vendor.shop_slug || slugifyShopName(vendor.shop_name, vendor.id);
        const storefrontUrl = `${APP_BASE}/boutique/${slug}`;

        const productsRes = await pool.query(
            `SELECT p.*,
                    COUNT(e.id)::int AS sales_count,
                    COALESCE(SUM(e.net_payout_amount), 0)::numeric(12,2) AS total_earned
             FROM products p
             LEFT JOIN escrow_orders e ON e.product_id = p.id
             WHERE p.vendor_id = $1
             GROUP BY p.id
             ORDER BY p.created_at DESC`,
            [vendorId]
        );

        const ordersRes = await pool.query(
            `SELECT e.*, p.title AS product_title
             FROM escrow_orders e
             LEFT JOIN products p ON e.product_id = p.id
             WHERE e.vendor_id = $1
             ORDER BY e.created_at DESC
             LIMIT 30`,
            [vendorId]
        );

        const statsRes = await pool.query(
            `SELECT
                COUNT(*)::int AS total_orders,
                COALESCE(SUM(gross_amount), 0)::numeric(12,2) AS gross_revenue,
                COALESCE(SUM(net_payout_amount), 0)::numeric(12,2) AS net_revenue,
                COALESCE(SUM(CASE WHEN status = 'PENDING_VALIDATION' THEN net_payout_amount ELSE 0 END), 0)::numeric(12,2) AS escrow_pending_amount,
                COUNT(CASE WHEN status = 'PENDING_VALIDATION' THEN 1 END)::int AS escrow_pending_count,
                COALESCE(SUM(CASE WHEN status = 'PAID_FAUCETPAY' THEN net_payout_amount ELSE 0 END), 0)::numeric(12,2) AS total_paid_faucetpay
             FROM escrow_orders
             WHERE vendor_id = $1`,
            [vendorId]
        );

        const visitsRes = await pool.query(
            `SELECT
                COUNT(*)::int AS total_visits,
                COUNT(DISTINCT COALESCE(visitor_key, id::text))::int AS unique_visitors
             FROM storefront_visits
             WHERE vendor_id = $1`,
            [vendorId]
        );

        const totalVisits = visitsRes.rows[0]?.total_visits || 0;
        const uniqueVisitors = visitsRes.rows[0]?.unique_visitors || 0;
        const totalOrders = statsRes.rows[0]?.total_orders || 0;
        const conversionRate = totalVisits > 0
            ? Number(((totalOrders / totalVisits) * 100).toFixed(2))
            : 0;

        const products = productsRes.rows.map(p => ({
            ...p,
            price_currency: p.price_currency || vendor.preferred_currency || 'CAD',
            images: Array.isArray(p.images) ? p.images : [],
            promo_url: `${storefrontUrl}#product-${p.id}`
        }));

        res.json({
            vendor: {
                ...vendor,
                shop_slug: slug,
                storefront_url: storefrontUrl
            },
            store_url: storefrontUrl,
            stats: {
                ...statsRes.rows[0],
                total_visits: totalVisits,
                unique_visitors: uniqueVisitors,
                conversion_rate: conversionRate,
                active_products: products.filter(p => p.status === 'ACTIVE').length,
                total_products: products.length,
                available_balance: Number(vendor.balance || 0).toFixed(2)
            },
            products,
            orders: ordersRes.rows.map(o => ({
                ...o,
                download_url: `${APP_BASE}/download/${o.download_token}`
            }))
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/products', async (req, res) => {
    try {
        const { vendor_id, title, description, category, price, price_currency, file_url, images, video_url } = req.body;

        const vendorRes = await pool.query('SELECT * FROM vendors WHERE id = $1', [vendor_id]);
        if (vendorRes.rows.length === 0) {
            return res.status(404).json({ error: 'Vendeur introuvable. Créez votre profil d’abord.' });
        }
        const vendor = vendorRes.rows[0];
        const slug = vendor.shop_slug || slugifyShopName(vendor.shop_name, vendor.id);
        const storefrontUrl = `${APP_BASE}/boutique/${slug}`;
        const prodCurr = String(price_currency || vendor.preferred_currency || 'CAD').toUpperCase().slice(0, 12);
        const shopifyEurPrice = Math.max(0.50, convertCurrency(price, prodCurr, 'EUR')).toFixed(2);

        const { cleanImages, cleanVideo } = sanitizeMediaInputs(images, video_url);

        const payload = {
            product: {
                title: String(title).trim(),
                body_html: buildProductHtml(description, vendor.shop_name, cleanVideo),
                vendor: vendor.shop_name,
                product_type: (category || 'Produit Numerique').trim(),
                status: 'active',
                images: cleanImages.map(src => ({ src })),
                variants: [{ price: String(shopifyEurPrice), requires_shipping: false, taxable: false }]
            }
        };

        const shopifyResponse = await shopifyRequest('POST', 'products.json', payload);
        const createdProduct = shopifyResponse.data.product;
        const variantId = createdProduct.variants[0].id;
        const handle = createdProduct.handle || '';

        const dbProduct = await pool.query(
            `INSERT INTO products
             (vendor_id, title, description, category, price, price_currency, file_url, images, video_url, shopify_product_id, shopify_variant_id, shopify_handle, status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, 'ACTIVE')
             RETURNING *`,
            [
                vendor_id,
                String(title).trim(),
                String(description || '').trim(),
                (category || 'Produit Numerique').trim(),
                price,
                prodCurr,
                String(file_url).trim(),
                JSON.stringify(cleanImages),
                cleanVideo,
                String(createdProduct.id),
                String(variantId),
                handle
            ]
        );

        const product = dbProduct.rows[0];
        product.promo_url = `${storefrontUrl}#product-${product.id}`;

        res.json({ product });
    } catch (err) {
        console.error('Erreur création produit :', err.response?.data || err.message);
        res.status(500).json({ error: 'Impossible de publier le produit : ' + JSON.stringify(err.response?.data?.errors || err.response?.data || err.message) });
    }
});

app.put('/api/products/:id', async (req, res) => {
    try {
        const productId = Number(req.params.id);
        const { vendor_id, title, description, category, price, price_currency, file_url, images, video_url, status } = req.body;

        const existingRes = await pool.query(
            `SELECT p.*, v.shop_name, v.shop_slug, v.preferred_currency FROM products p
             JOIN vendors v ON p.vendor_id = v.id
             WHERE p.id = $1 AND p.vendor_id = $2`,
            [productId, Number(vendor_id)]
        );

        if (existingRes.rows.length === 0) {
            return res.status(404).json({ error: 'Produit introuvable ou non autorisé pour ce vendeur.' });
        }

        const existing = existingRes.rows[0];
        const { cleanImages, cleanVideo } = sanitizeMediaInputs(images, video_url);
        const nextStatus = status === 'DRAFT' ? 'DRAFT' : 'ACTIVE';
        const prodCurr = String(price_currency || existing.price_currency || existing.preferred_currency || 'CAD').toUpperCase().slice(0, 12);
        const shopifyEurPrice = Math.max(0.50, convertCurrency(price, prodCurr, 'EUR')).toFixed(2);
        const slug = existing.shop_slug || slugifyShopName(existing.shop_name, existing.vendor_id);
        const storefrontUrl = `${APP_BASE}/boutique/${slug}`;

        let updatedHandle = existing.shopify_handle;

        if (existing.shopify_product_id) {
            const updatePayload = {
                product: {
                    id: Number(existing.shopify_product_id),
                    title: String(title).trim(),
                    body_html: buildProductHtml(description, existing.shop_name, cleanVideo),
                    product_type: (category || existing.category || 'Produit Numerique').trim(),
                    status: nextStatus === 'ACTIVE' ? 'active' : 'draft',
                    images: cleanImages.map(src => ({ src })),
                    variants: [
                        {
                            id: existing.shopify_variant_id ? Number(existing.shopify_variant_id) : undefined,
                            price: String(shopifyEurPrice),
                            requires_shipping: false,
                            taxable: false
                        }
                    ]
                }
            };

            const shopifyRes = await shopifyRequest('PUT', `products/${existing.shopify_product_id}.json`, updatePayload);
            updatedHandle = shopifyRes.data?.product?.handle || updatedHandle;
        }

        const updatedRes = await pool.query(
            `UPDATE products
             SET title = $1,
                 description = $2,
                 category = $3,
                 price = $4,
                 price_currency = $5,
                 file_url = $6,
                 images = $7::jsonb,
                 video_url = $8,
                 status = $9,
                 shopify_handle = $10,
                 updated_at = NOW()
             WHERE id = $11
             RETURNING *`,
            [
                String(title).trim(),
                String(description || '').trim(),
                (category || existing.category || 'Produit Numerique').trim(),
                price,
                prodCurr,
                String(file_url).trim(),
                JSON.stringify(cleanImages),
                cleanVideo,
                nextStatus,
                updatedHandle,
                productId
            ]
        );

        const updatedProduct = updatedRes.rows[0];
        updatedProduct.promo_url = `${storefrontUrl}#product-${updatedProduct.id}`;

        res.json({ product: updatedProduct });
    } catch (err) {
        console.error('Erreur mise à jour produit :', err.response?.data || err.message);
        res.status(500).json({ error: 'Impossible de modifier le produit : ' + JSON.stringify(err.response?.data?.errors || err.response?.data || err.message) });
    }
});

function verifyShopifyWebhook(req) {
    const hmacHeader = req.get('X-Shopify-Hmac-Sha256');
    if (!hmacHeader || !req.rawBody) return false;

    const secrets = [
        process.env.SHOPIFY_WEBHOOK_SECRET,
        process.env.SHOPIFY_CLIENT_SECRET
    ]
        .map(s => (s || '').trim())
        .filter(Boolean);

    return secrets.some(secret => {
        const generatedHash = crypto
            .createHmac('sha256', secret)
            .update(req.rawBody)
            .digest('base64');
        const a = Buffer.from(generatedHash);
        const b = Buffer.from(hmacHeader.trim());
        return a.length === b.length && crypto.timingSafeEqual(a, b);
    });
}

async function handleShopifyOrderWebhook(req, res) {
    try {
        if (!verifyShopifyWebhook(req)) {
            console.warn('Webhook rejeté : signature HMAC invalide');
            return res.status(401).send('Signature invalide');
        }

        const order = req.body || {};
        const baseOrderId = String(order.id || '');
        const customerEmail = order.email || order.contact_email || order.customer?.email || 'client@inconnu.com';
        const lineItems = Array.isArray(order.line_items) ? order.line_items : [];
        const totalPaidOrder = Number(order.total_price || 0);

        for (let idx = 0; idx < lineItems.length; idx++) {
            const item = lineItems[idx];
            const shopifyProductId = String(item.product_id || '');
            if (!shopifyProductId) continue;

            const prodRes = await pool.query(
                `SELECT p.*, v.preferred_currency FROM products p
                 JOIN vendors v ON p.vendor_id = v.id
                 WHERE p.shopify_product_id = $1`,
                [shopifyProductId]
            );

            if (prodRes.rows.length > 0) {
                const product = prodRes.rows[0];
                const rawGross = Number(item.price || 0) * Number(item.quantity || 1);
                const discountAllocated = Array.isArray(item.discount_allocations)
                    ? item.discount_allocations.reduce((sum, d) => sum + Number(d.amount || 0), 0)
                    : 0;
                const grossAmount = totalPaidOrder === 0
                    ? 0
                    : Math.max(0, Number((rawGross - discountAllocated).toFixed(4)));

                const feeCurr = product.price_currency || product.preferred_currency || 'CAD';
                const { commissionAmount, netPayoutAmount } = calculatePlatformFeeAndNet(grossAmount, feeCurr);
                const downloadToken = crypto.randomBytes(24).toString('hex');
                const validationDeadline = new Date(Date.now() + 24 * 60 * 60 * 1000);
                const lineOrderKey = `${baseOrderId}-${item.id || idx}`;

                await pool.query(
                    `INSERT INTO escrow_orders
                     (shopify_order_id, product_id, vendor_id, customer_email, gross_amount, commission_amount, net_payout_amount, download_token, status, validation_deadline)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PENDING_VALIDATION', $9)
                     ON CONFLICT (shopify_order_id) DO NOTHING`,
                    [lineOrderKey, product.id, product.vendor_id, customerEmail, grossAmount, commissionAmount, netPayoutAmount, downloadToken, validationDeadline]
                );

                console.log(`Commande ${lineOrderKey} créée (sans email). Lien produit/approbation : ${APP_BASE}/download/${downloadToken}`);
            } else {
                console.warn(`Produit Shopify ${shopifyProductId} introuvable dans PostgreSQL.`);
            }
        }

        res.status(200).send('OK');
    } catch (err) {
        console.error('Erreur webhook commande Shopify :', err.message);
        res.status(500).send('Erreur serveur');
    }
}

app.post('/webhooks/orders-paid', handleShopifyOrderWebhook);
app.post('/webhooks/orders-create', handleShopifyOrderWebhook);

app.get('/mes-commandes', async (req, res) => {
    try {
        const rawOrderId = String(req.query.order_id || '').trim().replace(/^#/, '');

        if (rawOrderId) {
            const orderRes = await pool.query(
                `SELECT v.shop_slug
                 FROM escrow_orders e
                 JOIN vendors v ON e.vendor_id = v.id
                 WHERE e.shopify_order_id = $1 OR e.shopify_order_id LIKE $2
                 ORDER BY e.id DESC LIMIT 1`,
                [rawOrderId, `${rawOrderId}-%`]
            );
            if (orderRes.rows.length > 0 && orderRes.rows[0].shop_slug) {
                return res.redirect(`/boutique/${orderRes.rows[0].shop_slug}?tab=orders&order_id=${encodeURIComponent(rawOrderId)}`);
            }
        }

        const lastOrderRes = await pool.query(
            `SELECT e.shopify_order_id, v.shop_slug
             FROM escrow_orders e
             JOIN vendors v ON e.vendor_id = v.id
             ORDER BY e.id DESC LIMIT 1`
        );

        const firstVendor = await pool.query('SELECT shop_slug FROM vendors ORDER BY id ASC LIMIT 1');
        const fallbackSlug = firstVendor.rows[0]?.shop_slug || 'officielle';
        const lastOrderSlug = lastOrderRes.rows[0]?.shop_slug || fallbackSlug;
        const lastCleanId = lastOrderRes.rows[0]?.shopify_order_id
            ? String(lastOrderRes.rows[0].shopify_order_id).split('-')[0]
            : '';

        return res.send(`<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="utf-8">
  <title>Redirection vers vos commandes...</title>
  <script>
    (function() {
      var savedSlug = localStorage.getItem('goda_last_shop_slug');
      var targetSlug = savedSlug || ${JSON.stringify(lastOrderSlug)};
      var targetUrl = '/boutique/' + encodeURIComponent(targetSlug) + '?tab=orders';
      if (!savedSlug && ${JSON.stringify(Boolean(lastCleanId))}) {
        targetUrl += '&order_id=' + encodeURIComponent(${JSON.stringify(lastCleanId)});
      }
      window.location.replace(targetUrl);
    })();
  </script>
</head>
<body style="font-family:sans-serif;padding:2rem;text-align:center;">
  Redirection vers votre espace commandes...
</body>
</html>`);
    } catch (err) {
        console.error('Erreur redirection /mes-commandes :', err.message);
        return res.redirect('/');
    }
});

app.get(['/boutique/:slug/legal', '/boutique/:slug', '/boutique'], (req, res) => {
    res.sendFile('boutique.html', { root: 'public' });
});

app.get('/about', (req, res) => {
    res.sendFile('about.html', { root: 'public' });
});

app.get('/legal', (req, res) => {
    res.sendFile('legal.html', { root: 'public' });
});

app.get('/download/:token', async (req, res) => {
    try {
        const resOrder = await pool.query(
            `SELECT e.*, p.title, p.description, p.file_url, p.images, p.video_url, v.shop_name
             FROM escrow_orders e
             JOIN products p ON e.product_id = p.id
             JOIN vendors v ON e.vendor_id = v.id
             WHERE e.download_token = $1`,
            [req.params.token]
        );

        if (resOrder.rows.length === 0) {
            return res.status(404).send('Lien de commande invalide ou introuvable.');
        }

        const order = resOrder.rows[0];
        const isResolved = order.status !== 'PENDING_VALIDATION';
        const isDisputed = order.status === 'DISPUTED';
        const coverImg = Array.isArray(order.images) && order.images[0] ? order.images[0] : '';

        res.send(`
            <!DOCTYPE html>
            <html lang="fr">
            <head>
                <meta charset="UTF-8">
                <meta name="viewport" content="width=device-width, initial-scale=1.0">
                <title>Votre commande - ${order.title}</title>
                <style>
                    body { font-family: system-ui, -apple-system, sans-serif; background: #f1f5f9; padding: 24px; color: #0f172a; }
                    .card { max-width: 620px; margin: 0 auto; background: white; padding: 32px; border-radius: 16px; box-shadow: 0 10px 25px rgba(15,23,42,0.08); }
                    .cover { width: 100%; max-height: 260px; object-fit: cover; border-radius: 10px; margin-bottom: 18px; }
                    .actions { display: flex; gap: 12px; flex-wrap: wrap; margin-top: 14px; }
                    .btn { display: inline-block; padding: 13px 22px; background: #059669; color: white; text-decoration: none; border-radius: 8px; font-weight: 600; border: none; cursor: pointer; font-size: 1rem; margin-top: 12px; }
                    .btn-blue { background: #2563eb; margin-top: 0; }
                    .btn-red { background: #dc2626; margin-top: 0; }
                    .badge { display: inline-block; padding: 5px 12px; border-radius: 999px; font-size: 0.85rem; font-weight: 600; background: #fef3c7; color: #92400e; }
                    .badge-ok { background: #d1fae5; color: #065f46; }
                    .badge-err { background: #fee2e2; color: #991b1b; }
                </style>
            </head>
            <body>
                <div class="card">
                    ${coverImg ? `<img class="cover" src="${coverImg}" alt="${order.title}">` : ''}
                    <h1 style="margin-top:0;">${order.title}</h1>
                    <p style="color:#475569;">Vendu par <strong>${order.shop_name}</strong></p>
                    <p>${order.description || ''}</p>
                    <p><strong>Statut :</strong> <span class="badge ${isDisputed ? 'badge-err' : (isResolved ? 'badge-ok' : '')}">${order.status}</span></p>
                    <a class="btn" href="${order.file_url}" target="_blank">Accéder / Télécharger le produit</a>
                    <hr style="margin: 26px 0; border: 0; border-top: 1px solid #e2e8f0;">
                    ${isDisputed
                        ? `<p style="color:#991b1b;font-weight:600;">Commande refusée : le versement automatique au vendeur est suspendu en attente de vérification.</p>`
                        : (isResolved
                            ? `<p style="color:#065f46;font-weight:500;">Commande approuvée. Le montant a été crédité au vendeur et envoyé automatiquement en TRX sur FaucetPay (cryptomonnaie)${order.payout_reference ? ` (Réf : <strong>${order.payout_reference}</strong>)` : ''}.</p>`
                            : `<p style="color:#334155;">Vérifiez votre produit ci-dessus. Cliquez sur <strong>Approuver la commande</strong> pour libérer immédiatement le paiement en TRX sur FaucetPay (cryptomonnaie), ou sur <strong>Refuser la commande</strong> en cas de problème. Sans action de votre part, la commande sera approuvée automatiquement sous 24h maximum.</p>
                               <div class="actions">
                                   <form method="POST" action="/download/${order.download_token}/confirm">
                                       <button type="submit" class="btn btn-blue">Approuver la commande</button>
                                   </form>
                                   <form method="POST" action="/download/${order.download_token}/dispute">
                                       <button type="submit" class="btn btn-red">Refuser la commande</button>
                                   </form>
                               </div>`
                        )
                    }
                </div>
            </body>
            </html>
        `);
    } catch (err) {
        res.status(500).send('Erreur : ' + err.message);
    }
});

app.post('/download/:token/confirm', async (req, res) => {
    try {
        const resOrder = await pool.query(
            'SELECT id FROM escrow_orders WHERE download_token = $1',
            [req.params.token]
        );
        if (resOrder.rows.length === 0) {
            return res.status(404).send('Commande introuvable.');
        }

        await approveAndPayOrder(resOrder.rows[0].id, false);
        res.redirect(`/download/${req.params.token}`);
    } catch (err) {
        res.status(500).send('Erreur lors de l’approbation : ' + err.message);
    }
});

app.post('/download/:token/dispute', async (req, res) => {
    try {
        const resOrder = await pool.query(
            'SELECT id FROM escrow_orders WHERE download_token = $1',
            [req.params.token]
        );
        if (resOrder.rows.length === 0) {
            return res.status(404).send('Commande introuvable.');
        }

        await disputeEscrowOrder(resOrder.rows[0].id);
        res.redirect(`/download/${req.params.token}`);
    } catch (err) {
        res.status(500).send('Erreur lors du refus : ' + err.message);
    }
});

app.post('/api/escrow-orders/:id/approve', async (req, res) => {
    try {
        const orderId = Number(req.params.id);
        const result = await approveAndPayOrder(orderId, false);
        if (!result.ok) return res.status(404).json(result);
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/escrow-orders/:id/dispute', async (req, res) => {
    try {
        const orderId = Number(req.params.id);
        const order = await disputeEscrowOrder(orderId);
        if (!order) return res.status(404).json({ error: 'Commande introuvable.' });
        res.json({ ok: true, order });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/escrow-orders', async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT e.*, p.title AS product_title, v.shop_name, v.faucetpay_email, v.balance AS vendor_balance
            FROM escrow_orders e
            LEFT JOIN products p ON e.product_id = p.id
            LEFT JOIN vendors v ON e.vendor_id = v.id
            ORDER BY e.created_at DESC
        `);
        res.json({ orders: result.rows });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/admin/litiges', async (req, res) => {
    try {
        const key = String(req.query.key || '');
        const adminSecret = process.env.ADMIN_SECRET || '';
        if (!adminSecret || key !== adminSecret) {
            return res.status(403).send('Accès refusé. Ajoutez ?key=VOTRE_ADMIN_SECRET dans l’URL.');
        }

        const [
            platformStatsRes,
            topVendorsRes,
            disputesRes
        ] = await Promise.all([
            pool.query(`
                SELECT
                    (SELECT COUNT(*)::int FROM vendors) AS total_vendors,
                    (SELECT COUNT(*)::int FROM products) AS total_products,
                    (SELECT COUNT(*)::int FROM products WHERE status = 'ACTIVE') AS active_products,
                    (SELECT COUNT(*)::int FROM storefront_visits) AS total_visits,
                    (SELECT COUNT(DISTINCT COALESCE(visitor_key, id::text))::int FROM storefront_visits) AS unique_visitors,
                    (SELECT COUNT(*)::int FROM storefront_visits WHERE created_at >= DATE_TRUNC('day', NOW())) AS visits_today,
                    (SELECT COUNT(*)::int FROM storefront_visits WHERE created_at >= NOW() - INTERVAL '7 days') AS visits_7d,
                    (SELECT COUNT(*)::int FROM escrow_orders WHERE status <> 'REFUNDED') AS total_orders,
                    (SELECT COALESCE(SUM(gross_amount), 0)::numeric(12,2) FROM escrow_orders WHERE status <> 'REFUNDED') AS total_gross,
                    (SELECT COALESCE(SUM(commission_amount), 0)::numeric(12,2) FROM escrow_orders WHERE status <> 'REFUNDED') AS platform_profit,
                    (SELECT COALESCE(SUM(net_payout_amount), 0)::numeric(12,2) FROM escrow_orders WHERE status = 'PENDING_VALIDATION') AS pending_escrow_net,
                    (SELECT COUNT(*)::int FROM escrow_orders WHERE status = 'PENDING_VALIDATION') AS pending_escrow_count,
                    (SELECT COALESCE(SUM(net_payout_amount), 0)::numeric(12,2) FROM escrow_orders WHERE status = 'DISPUTED') AS disputed_net_total,
                    (SELECT COUNT(*)::int FROM escrow_orders WHERE status = 'DISPUTED') AS disputed_count
            `),
            pool.query(`
                SELECT
                    v.id,
                    v.shop_name,
                    v.shop_slug,
                    v.email,
                    v.country_code,
                    v.preferred_currency,
                    v.faucetpay_email,
                    v.balance,
                    v.created_at,
                    COUNT(DISTINCT p.id)::int AS products_count,
                    COUNT(DISTINCT sv.id)::int AS total_visits,
                    COUNT(DISTINCT CASE WHEN sv.created_at >= DATE_TRUNC('day', NOW()) THEN sv.id END)::int AS visits_today,
                    COUNT(DISTINCT CASE WHEN sv.created_at >= NOW() - INTERVAL '7 days' THEN sv.id END)::int AS visits_7d,
                    COUNT(DISTINCT CASE WHEN eo.status <> 'REFUNDED' THEN eo.id END)::int AS orders_count,
                    COALESCE(SUM(CASE WHEN eo.status <> 'REFUNDED' THEN eo.gross_amount ELSE 0 END), 0)::numeric(12,2) AS gross_volume,
                    COALESCE(SUM(CASE WHEN eo.status <> 'REFUNDED' THEN eo.commission_amount ELSE 0 END), 0)::numeric(12,2) AS platform_fee_generated,
                    COALESCE(SUM(CASE WHEN eo.status <> 'REFUNDED' THEN eo.net_payout_amount ELSE 0 END), 0)::numeric(12,2) AS vendor_net_total
                FROM vendors v
                LEFT JOIN products p ON p.vendor_id = v.id
                LEFT JOIN storefront_visits sv ON sv.vendor_id = v.id
                LEFT JOIN escrow_orders eo ON eo.vendor_id = v.id
                GROUP BY v.id
                ORDER BY gross_volume DESC, total_visits DESC, v.id DESC
                LIMIT 25
            `),
            pool.query(`
                SELECT e.*,
                       p.title AS product_title,
                       p.file_url,
                       p.price_currency,
                       v.shop_name,
                       v.shop_slug,
                       v.email AS vendor_email,
                       v.faucetpay_email
                FROM escrow_orders e
                LEFT JOIN products p ON e.product_id = p.id
                LEFT JOIN vendors v ON e.vendor_id = v.id
                WHERE e.status = 'DISPUTED'
                ORDER BY e.validated_at DESC NULLS LAST, e.id DESC
            `)
        ]);

        const stats = platformStatsRes.rows[0] || {};
        const conversionRate = Number(stats.total_visits || 0) > 0
            ? ((Number(stats.total_orders || 0) / Number(stats.total_visits || 1)) * 100).toFixed(2)
            : '0.00';

        const vendorsRowsHtml = topVendorsRes.rows.length === 0
            ? `<tr><td colspan="8" class="muted-cell">Aucune boutique créée pour le moment.</td></tr>`
            : topVendorsRes.rows.map((v, idx) => {
                const slug = v.shop_slug || slugifyShopName(v.shop_name, v.id);
                const storeUrl = `${APP_BASE}/boutique/${slug}`;
                const curr = v.preferred_currency || 'CAD';
                return `
                    <tr>
                        <td><span class="rank-pill">#${idx + 1}</span></td>
                        <td>
                            <div class="vendor-name"><a href="${storeUrl}" target="_blank" rel="noopener">${v.shop_name}</a></div>
                            <div class="vendor-sub">${v.email} &bull; ${v.country_code || '—'} &bull; <code>${v.faucetpay_email || '—'}</code></div>
                        </td>
                        <td><strong>${v.products_count}</strong></td>
                        <td>
                            <strong>${v.total_visits}</strong> total
                            <div class="sub-metric">Aujourd'hui : <strong>${v.visits_today}</strong> &bull; 7j : ${v.visits_7d}</div>
                        </td>
                        <td><strong>${v.orders_count}</strong></td>
                        <td><strong>${Number(v.gross_volume || 0).toFixed(2)} ${curr}</strong></td>
                        <td><span class="profit-badge">+${Number(v.platform_fee_generated || 0).toFixed(2)} ${curr}</span></td>
                        <td>${Number(v.vendor_net_total || 0).toFixed(2)} ${curr}</td>
                    </tr>
                `;
            }).join('');

        const disputesHtml = disputesRes.rows.length === 0
            ? `<div class="empty-box">
                <h3>Aucun litige en attente</h3>
                <p>Toutes les commandes refusées ont été résolues ou aucun acheteur n'a ouvert de litige.</p>
               </div>`
            : disputesRes.rows.map(o => {
                const vendorSlug = o.shop_slug || slugifyShopName(o.shop_name, o.vendor_id);
                const productSheetUrl = o.product_id
                    ? `${APP_BASE}/boutique/${vendorSlug}#product-${o.product_id}`
                    : `${APP_BASE}/boutique/${vendorSlug}`;
                const buyerOrderUrl = `${APP_BASE}/download/${o.download_token}`;
                const curr = o.price_currency || 'CAD';
                const disputedAt = o.validated_at
                    ? new Date(o.validated_at).toLocaleString('fr-CA')
                    : 'Date non précisée';

                return `
                    <article class="dispute-card">
                        <div class="card-header">
                            <div>
                                <span class="badge-dispute">DISPUTED</span>
                                <h3>Commande #${o.id} — ${o.product_title || 'Produit Numérique'}</h3>
                                <div class="sub-id">Réf. Shopify : <code>${o.shopify_order_id}</code> &bull; Refusée le ${disputedAt}</div>
                            </div>
                            <div class="amount-box">
                                <div class="amount-label">Gain net vendeur</div>
                                <div class="amount-value">${Number(o.net_payout_amount || 0).toFixed(2)} ${curr}</div>
                                <div class="amount-sub">Brut : ${Number(o.gross_amount || 0).toFixed(2)} ${curr} &bull; Frais : ${Number(o.commission_amount || 0).toFixed(2)} ${curr}</div>
                            </div>
                        </div>

                        <div class="meta-grid">
                            <div class="meta-box">
                                <div class="meta-title">Vendeur &amp; Paiement</div>
                                <div><strong>${o.shop_name || 'Boutique'}</strong> (${o.vendor_email || '—'})</div>
                                <div class="muted">FaucetPay TRX : <code>${o.faucetpay_email || '—'}</code></div>
                            </div>
                            <div class="meta-box">
                                <div class="meta-title">Acheteur</div>
                                <div><strong>${o.customer_email || '—'}</strong></div>
                                <div class="muted">Statut séquestre : gelé en attente de décision</div>
                            </div>
                        </div>

                        <div class="links-bar">
                            <a class="link-chip link-product" href="${productSheetUrl}" target="_blank" rel="noopener">
                                &#128722; Voir la fiche produit
                            </a>
                            ${o.file_url ? `
                                <a class="link-chip link-file" href="${o.file_url}" target="_blank" rel="noopener">
                                    &#128196; Ouvrir le fichier du vendeur
                                </a>
                            ` : `<span class="link-chip link-disabled">Aucun fichier lié</span>`}
                            <a class="link-chip link-order" href="${buyerOrderUrl}" target="_blank" rel="noopener">
                                &#128279; Page commande client
                            </a>
                        </div>

                        <div class="actions-bar">
                            <form method="POST" action="/admin/litiges/${o.id}/liberer-vendeur?key=${encodeURIComponent(key)}" onsubmit="return confirm('Confirmer le paiement TRX au vendeur pour la commande #${o.id} ?');">
                                <button type="submit" class="btn btn-approve">
                                    Donner raison au vendeur (Payer TRX)
                                </button>
                            </form>
                            <form method="POST" action="/admin/litiges/${o.id}/confirmer-remboursement?key=${encodeURIComponent(key)}" onsubmit="return confirm('Confirmer que le remboursement Shopify a bien été effectué pour la commande #${o.id} ?');">
                                <button type="submit" class="btn btn-refund">
                                    Clôturer après remboursement Shopify
                                </button>
                            </form>
                        </div>
                    </article>
                `;
            }).join('');

        res.send(`<!DOCTYPE html>
<html lang="fr">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Tableau de Bord Admin — Marketplace &amp; Litiges</title>
    <style>
        * { box-sizing: border-box; }
        body {
            margin: 0;
            font-family: 'Inter', system-ui, -apple-system, sans-serif;
            background: #f1f5f9;
            color: #0f172a;
            padding: 28px 18px 64px;
        }
        .wrap { max-width: 1120px; margin: 0 auto; }
        .top-banner {
            background: linear-gradient(135deg, #0f172a 0%, #1e293b 100%);
            color: #fff;
            border-radius: 20px;
            padding: 26px 30px;
            margin-bottom: 22px;
            display: flex;
            justify-content: space-between;
            align-items: center;
            gap: 16px;
            flex-wrap: wrap;
            box-shadow: 0 14px 30px rgba(15, 23, 42, 0.16);
        }
        .top-banner h1 { margin: 0 0 6px; font-size: 1.6rem; }
        .top-banner p { margin: 0; color: #cbd5e1; font-size: 0.92rem; }
        .banner-actions { display: flex; gap: 10px; flex-wrap: wrap; }
        .nav-pill {
            color: #fff;
            background: rgba(255, 255, 255, 0.12);
            border: 1px solid rgba(255, 255, 255, 0.18);
            padding: 9px 14px;
            border-radius: 10px;
            text-decoration: none;
            font-size: 0.85rem;
            font-weight: 700;
        }
        .nav-pill:hover { background: rgba(255, 255, 255, 0.2); }
        .kpi-grid {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
            gap: 14px;
            margin-bottom: 24px;
        }
        .kpi-card {
            background: #fff;
            border: 1px solid #e2e8f0;
            border-radius: 16px;
            padding: 18px 20px;
            box-shadow: 0 6px 16px rgba(15, 23, 42, 0.04);
        }
        .kpi-label {
            font-size: 0.76rem;
            font-weight: 700;
            text-transform: uppercase;
            letter-spacing: 0.04em;
            color: #64748b;
            margin-bottom: 6px;
        }
        .kpi-value {
            font-size: 1.5rem;
            font-weight: 800;
            color: #0f172a;
        }
        .kpi-value.profit { color: #059669; }
        .kpi-value.alert { color: #dc2626; }
        .kpi-sub {
            margin-top: 6px;
            font-size: 0.8rem;
            color: #475569;
        }
        .section-box {
            background: #fff;
            border: 1px solid #e2e8f0;
            border-radius: 18px;
            padding: 24px;
            margin-bottom: 24px;
            box-shadow: 0 6px 18px rgba(15, 23, 42, 0.05);
        }
        .section-head {
            display: flex;
            justify-content: space-between;
            align-items: baseline;
            gap: 12px;
            flex-wrap: wrap;
            margin-bottom: 16px;
        }
        .section-head h2 { margin: 0; font-size: 1.25rem; }
        .section-head span { font-size: 0.85rem; color: #64748b; }
        .table-wrap { overflow-x: auto; }
        table {
            width: 100%;
            border-collapse: collapse;
            font-size: 0.88rem;
        }
        th {
            text-align: left;
            font-size: 0.75rem;
            text-transform: uppercase;
            letter-spacing: 0.04em;
            color: #64748b;
            padding: 10px 12px;
            border-bottom: 2px solid #e2e8f0;
            background: #f8fafc;
        }
        td {
            padding: 12px;
            border-bottom: 1px solid #f1f5f9;
            vertical-align: top;
        }
        tr:hover td { background: #f8fafc; }
        .rank-pill {
            display: inline-block;
            background: #e2e8f0;
            color: #0f172a;
            font-weight: 800;
            font-size: 0.78rem;
            padding: 3px 8px;
            border-radius: 999px;
        }
        .vendor-name a { color: #0f172a; font-weight: 700; text-decoration: none; }
        .vendor-name a:hover { color: #2563eb; text-decoration: underline; }
        .vendor-sub, .sub-metric { font-size: 0.78rem; color: #64748b; margin-top: 3px; }
        .profit-badge {
            display: inline-block;
            background: #d1fae5;
            color: #065f46;
            font-weight: 800;
            padding: 4px 9px;
            border-radius: 8px;
            font-size: 0.82rem;
        }
        .muted-cell { text-align: center; color: #64748b; padding: 24px; }
        .dispute-card {
            background: #f8fafc;
            border: 1px solid #e2e8f0;
            border-radius: 16px;
            padding: 20px 22px;
            margin-bottom: 14px;
        }
        .card-header {
            display: flex;
            justify-content: space-between;
            align-items: flex-start;
            gap: 16px;
            flex-wrap: wrap;
            padding-bottom: 14px;
            border-bottom: 1px solid #e2e8f0;
        }
        .badge-dispute {
            display: inline-block;
            background: #fee2e2;
            color: #991b1b;
            font-size: 0.74rem;
            font-weight: 800;
            padding: 4px 10px;
            border-radius: 999px;
            margin-bottom: 6px;
        }
        .card-header h3 { margin: 0 0 4px; font-size: 1.12rem; }
        .sub-id { font-size: 0.82rem; color: #64748b; }
        .amount-box {
            text-align: right;
            background: #fff;
            border: 1px solid #e2e8f0;
            border-radius: 12px;
            padding: 10px 14px;
        }
        .amount-label { font-size: 0.74rem; color: #64748b; font-weight: 600; }
        .amount-value { font-size: 1.2rem; font-weight: 800; color: #0f172a; }
        .amount-sub { font-size: 0.75rem; color: #64748b; margin-top: 2px; }
        .meta-grid {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(250px, 1fr));
            gap: 12px;
            margin: 14px 0;
        }
        .meta-box {
            background: #fff;
            border: 1px solid #e2e8f0;
            border-radius: 12px;
            padding: 12px 14px;
            font-size: 0.86rem;
        }
        .meta-title {
            font-size: 0.72rem;
            font-weight: 700;
            text-transform: uppercase;
            color: #64748b;
            margin-bottom: 4px;
        }
        .muted { color: #475569; font-size: 0.82rem; margin-top: 4px; }
        .links-bar {
            display: flex;
            gap: 10px;
            flex-wrap: wrap;
            margin: 12px 0 16px;
        }
        .link-chip {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            padding: 8px 13px;
            border-radius: 10px;
            font-size: 0.84rem;
            font-weight: 700;
            text-decoration: none;
            border: 1px solid transparent;
        }
        .link-product { background: #eff6ff; color: #1d4ed8; border-color: #bfdbfe; }
        .link-file { background: #ecfdf5; color: #047857; border-color: #a7f3d0; }
        .link-order { background: #e2e8f0; color: #0f172a; border-color: #cbd5e1; }
        .link-disabled { background: #f1f5f9; color: #94a3b8; }
        .actions-bar {
            display: flex;
            gap: 12px;
            flex-wrap: wrap;
            padding-top: 12px;
            border-top: 1px solid #e2e8f0;
        }
        .btn {
            border: none;
            padding: 10px 16px;
            border-radius: 10px;
            font-size: 0.88rem;
            font-weight: 700;
            cursor: pointer;
        }
        .btn-approve { background: #059669; color: #fff; }
        .btn-refund { background: #dc2626; color: #fff; }
        .empty-box {
            border: 1px dashed #cbd5e1;
            border-radius: 14px;
            padding: 30px 20px;
            text-align: center;
            color: #475569;
        }
        code { background: rgba(15, 23, 42, 0.06); padding: 2px 6px; border-radius: 5px; }
    </style>
</head>
<body>
    <div class="wrap">
        <div class="top-banner">
            <div>
                <h1>Tableau de Bord Admin — Plateforme &amp; Litiges</h1>
                <p>Suivi global des boutiques, du trafic journalier, de vos commissions et des litiges à trancher.</p>
            </div>
            <div class="banner-actions">
                <a class="nav-pill" href="#top-vendeurs">Top Vendeurs</a>
                <a class="nav-pill" href="#section-litiges">Litiges (${stats.disputed_count || 0})</a>
                <a class="nav-pill" href="/api/escrow-orders" target="_blank" rel="noopener">JSON Commandes</a>
            </div>
        </div>

        <div class="kpi-grid">
            <div class="kpi-card">
                <div class="kpi-label">Boutiques créées</div>
                <div class="kpi-value">${stats.total_vendors || 0}</div>
                <div class="kpi-sub">${stats.active_products || 0} produits actifs / ${stats.total_products || 0} total</div>
            </div>

            <div class="kpi-card">
                <div class="kpi-label">Visiteurs envoyés (Total)</div>
                <div class="kpi-value">${stats.total_visits || 0}</div>
                <div class="kpi-sub">Aujourd'hui : <strong>${stats.visits_today || 0}</strong> &bull; 7j : ${stats.visits_7d || 0} &bull; Uniques : ${stats.unique_visitors || 0}</div>
            </div>

            <div class="kpi-card">
                <div class="kpi-label">Ventes totales</div>
                <div class="kpi-value">${stats.total_orders || 0}</div>
                <div class="kpi-sub">Volume brut : <strong>${Number(stats.total_gross || 0).toFixed(2)}</strong> &bull; Conv. : ${conversionRate}%</div>
            </div>

            <div class="kpi-card">
                <div class="kpi-label">Bénéfice plateforme (Frais)</div>
                <div class="kpi-value profit">+${Number(stats.platform_profit || 0).toFixed(2)}</div>
                <div class="kpi-sub">Séquestre actif : ${Number(stats.pending_escrow_net || 0).toFixed(2)} (${stats.pending_escrow_count || 0} cmd)</div>
            </div>

            <div class="kpi-card">
                <div class="kpi-label">Litiges actifs (DISPUTED)</div>
                <div class="kpi-value alert">${stats.disputed_count || 0}</div>
                <div class="kpi-sub">Montant net gelé : <strong>${Number(stats.disputed_net_total || 0).toFixed(2)}</strong></div>
            </div>
        </div>

        <section id="top-vendeurs" class="section-box">
            <div class="section-head">
                <h2>Top Vendeurs &amp; Trafic par Boutique</h2>
                <span>Classement par volume brut généré (visites enregistrées via /api/storefront/:id/visit)</span>
            </div>
            <div class="table-wrap">
                <table>
                    <thead>
                        <tr>
                            <th>Rang</th>
                            <th>Boutique &amp; Vendeur</th>
                            <th>Produits</th>
                            <th>Visites (Total / Jour)</th>
                            <th>Ventes</th>
                            <th>Volume Brut</th>
                            <th>Bénéfice Plateforme</th>
                            <th>Net Vendeur</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${vendorsRowsHtml}
                    </tbody>
                </table>
            </div>
        </section>

        <section id="section-litiges" class="section-box">
            <div class="section-head">
                <h2>Résolution des Litiges (DISPUTED)</h2>
                <span>Vérifiez la fiche produit et le fichier du vendeur avant de payer ou clôturer</span>
            </div>
            ${disputesHtml}
        </section>
    </div>
</body>
</html>`);
    } catch (err) {
        res.status(500).send('Erreur : ' + err.message);
    }
});

app.post('/admin/litiges/:id/liberer-vendeur', async (req, res) => {
    try {
        const key = String(req.query.key || '');
        if (!process.env.ADMIN_SECRET || key !== process.env.ADMIN_SECRET) {
            return res.status(403).send('Accès refusé.');
        }
        const orderId = Number(req.params.id);
        await pool.query(`UPDATE escrow_orders SET status = 'PENDING_VALIDATION' WHERE id = $1 AND status = 'DISPUTED'`, [orderId]);
        await approveAndPayOrder(orderId, false);
        res.redirect(`/admin/litiges?key=${encodeURIComponent(key)}`);
    } catch (err) {
        res.status(500).send('Erreur : ' + err.message);
    }
});

app.post('/admin/litiges/:id/confirmer-remboursement', async (req, res) => {
    try {
        const key = String(req.query.key || '');
        if (!process.env.ADMIN_SECRET || key !== process.env.ADMIN_SECRET) {
            return res.status(403).send('Accès refusé.');
        }
        const orderId = Number(req.params.id);
        await pool.query(`UPDATE escrow_orders SET status = 'REFUNDED' WHERE id = $1 AND status = 'DISPUTED'`, [orderId]);
        res.redirect(`/admin/litiges?key=${encodeURIComponent(key)}`);
    } catch (err) {
        res.status(500).send('Erreur : ' + err.message);
    }
});

setInterval(async () => {
    try {
        const expiredOrders = await pool.query(`
            SELECT id FROM escrow_orders
            WHERE status = 'PENDING_VALIDATION' AND validation_deadline <= NOW()
        `);

        for (const row of expiredOrders.rows) {
            await approveAndPayOrder(row.id, true);
        }
    } catch (err) {
        console.error('Erreur tâche automatique 24h FaucetPay :', err.message);
    }
}, 5 * 60 * 1000);

app.get('/', (req, res) => {
    res.sendFile('index.html', { root: 'public' });
});

const PORT = process.env.PORT || 3000;
initDatabase().then(() => {
    app.listen(PORT, '0.0.0.0', () => {
        console.log(`Serveur demarre sur le port ${PORT}`);
    });
});