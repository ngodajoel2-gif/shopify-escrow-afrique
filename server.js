require('dotenv').config();
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const { Pool } = require('pg');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static('public'));

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

const AFRICAN_COUNTRIES = [
    'DZ','AO','BJ','BW','BF','BI','CV','CM','CF','TD','KM','CG','CD','CI','DJ',
    'EG','GQ','ER','SZ','ET','GA','GM','GH','GN','GW','KE','LS','LR','LY','MG',
    'MW','ML','MR','MU','MA','MZ','NA','NE','NG','RW','ST','SN','SC','SL','SO',
    'ZA','SS','SD','TZ','TG','TN','UG','ZM','ZW'
];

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
                country_code VARCHAR(5) NOT NULL,
                payment_method VARCHAR(50) NOT NULL,
                payout_account VARCHAR(255) NOT NULL,
                currency VARCHAR(10) DEFAULT 'XOF',
                commission_rate NUMERIC(5,2) DEFAULT 10.00,
                created_at TIMESTAMP DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS products (
                id SERIAL PRIMARY KEY,
                vendor_id INTEGER REFERENCES vendors(id) ON DELETE CASCADE,
                title VARCHAR(255) NOT NULL,
                price NUMERIC(12,2) NOT NULL,
                file_url TEXT NOT NULL,
                shopify_product_id VARCHAR(100),
                shopify_variant_id VARCHAR(100),
                status VARCHAR(30) DEFAULT 'ACTIVE',
                created_at TIMESTAMP DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS escrow_orders (
                id SERIAL PRIMARY KEY,
                shopify_order_id VARCHAR(100) UNIQUE NOT NULL,
                product_id INTEGER REFERENCES products(id),
                vendor_id INTEGER REFERENCES vendors(id),
                customer_email VARCHAR(255) NOT NULL,
                gross_amount NUMERIC(12,2) NOT NULL,
                commission_amount NUMERIC(12,2) NOT NULL,
                net_payout_amount NUMERIC(12,2) NOT NULL,
                download_token VARCHAR(128) UNIQUE NOT NULL,
                status VARCHAR(30) DEFAULT 'PENDING_VALIDATION',
                validation_deadline TIMESTAMP NOT NULL,
                validated_at TIMESTAMP,
                payout_reference VARCHAR(255),
                created_at TIMESTAMP DEFAULT NOW()
            );
        `);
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

app.get('/auth', (req, res) => {
    const shop = req.query.shop || process.env.SHOPIFY_STORE_DOMAIN;
    const scopes = 'write_products,read_products,read_orders';
    const redirectUri = `${process.env.APP_BASE_URL}/auth/callback`;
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
        console.error('Erreur OAuth Shopify :', err.response?.data || err.message);
        res.status(500).send('Erreur lors de la connexion a Shopify : ' + JSON.stringify(err.response?.data || err.message));
    }
});

app.post('/api/vendors', async (req, res) => {
    try {
        const { email, shop_name, country_code, payment_method, payout_account } = req.body;
        const code = (country_code || '').toUpperCase();

        if (!AFRICAN_COUNTRIES.includes(code)) {
            return res.status(400).json({ error: 'Seuls les paiements locaux en Afrique sont autorises.' });
        }

        const result = await pool.query(
            `INSERT INTO vendors (email, shop_name, country_code, payment_method, payout_account)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (email) DO UPDATE SET
                shop_name = EXCLUDED.shop_name,
                country_code = EXCLUDED.country_code,
                payment_method = EXCLUDED.payment_method,
                payout_account = EXCLUDED.payout_account
             RETURNING *`,
            [email, shop_name, code, payment_method, payout_account]
        );

        res.json({ vendor: result.rows[0] });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/products', async (req, res) => {
    try {
        const { vendor_id, title, price, file_url } = req.body;
        let token = await getShopifyToken();
        if (!token) {
            return res.status(401).json({ error: 'Boutique Shopify non connectee. Ouvrez /auth d abord.' });
        }

        const vendorRes = await pool.query('SELECT * FROM vendors WHERE id = $1', [vendor_id]);
        if (vendorRes.rows.length === 0) {
            return res.status(404).json({ error: 'Vendeur introuvable. Creez votre profil d abord.' });
        }
        const vendor = vendorRes.rows[0];

        const shopifyUrl = `https://${process.env.SHOPIFY_STORE_DOMAIN}/admin/api/2026-10/products.json`;
        const payload = {
            product: {
                title: title,
                body_html: `<p>Produit numerique vendu par <strong>${vendor.shop_name}</strong>. Protection acheteur 24h incluse.</p>`,
                vendor: vendor.shop_name,
                product_type: 'Produit Numerique',
                variants: [{ price: String(price), requires_shipping: false, taxable: false }]
            }
        };

        let shopifyResponse;
        try {
            shopifyResponse = await axios.post(shopifyUrl, payload, {
                headers: {
                    'X-Shopify-Access-Token': token,
                    'Content-Type': 'application/json'
                }
            });
        } catch (apiErr) {
            if (apiErr.response?.status === 401 || JSON.stringify(apiErr.response?.data || '').includes('Non-expiring')) {
                const rowRes = await pool.query(
                    'SELECT refresh_token FROM shop_settings WHERE shop_domain = $1',
                    [process.env.SHOPIFY_STORE_DOMAIN]
                );
                token = await refreshShopifyToken(process.env.SHOPIFY_STORE_DOMAIN, rowRes.rows[0]?.refresh_token);
                if (!token) {
                    token = await requestClientCredentialsToken(process.env.SHOPIFY_STORE_DOMAIN);
                }
                if (token) {
                    shopifyResponse = await axios.post(shopifyUrl, payload, {
                        headers: {
                            'X-Shopify-Access-Token': token,
                            'Content-Type': 'application/json'
                        }
                    });
                } else {
                    throw apiErr;
                }
            } else {
                throw apiErr;
            }
        }

        const createdProduct = shopifyResponse.data.product;
        const variantId = createdProduct.variants[0].id;

        const dbProduct = await pool.query(
            `INSERT INTO products (vendor_id, title, price, file_url, shopify_product_id, shopify_variant_id)
             VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
            [vendor_id, title, price, file_url, String(createdProduct.id), String(variantId)]
        );

        res.json({ product: dbProduct.rows[0] });
    } catch (err) {
        console.error('Erreur Shopify :', err.response?.data || err.message);
        res.status(500).json({ error: 'Impossible de publier sur Shopify : ' + JSON.stringify(err.response?.data?.errors || err.response?.data || err.message) });
    }
});

app.get('/', (req, res) => {
    res.redirect('/vendeur.html');
});

const PORT = process.env.PORT || 3000;
initDatabase().then(() => {
    app.listen(PORT, () => {
        console.log(`Serveur demarre sur le port ${PORT}`);
    });
});