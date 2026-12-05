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
                updated_at TIMESTAMP DEFAULT NOW()
            );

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
        console.log('✅ Tables PostgreSQL prêtes !');
    } finally {
        client.release();
    }
}

// Récupère le token Shopify (depuis .env ou depuis la base après installation OAuth)
async function getShopifyToken() {
    if (process.env.SHOPIFY_ADMIN_TOKEN) return process.env.SHOPIFY_ADMIN_TOKEN;
    const res = await pool.query(
        'SELECT access_token FROM shop_settings WHERE shop_domain = $1',
        [process.env.SHOPIFY_STORE_DOMAIN]
    );
    return res.rows[0]?.access_token || null;
}

// Route 1 : Démarrer l'installation sur ta boutique Shopify
app.get('/auth', (req, res) => {
    const shop = req.query.shop || process.env.SHOPIFY_STORE_DOMAIN;
    const scopes = 'write_products,read_products,read_orders';
    const redirectUri = `${process.env.APP_BASE_URL}/auth/callback`;
    const installUrl = `https://${shop}/admin/oauth/authorize?client_id=${process.env.SHOPIFY_CLIENT_ID}&scope=${scopes}&redirect_uri=${encodeURIComponent(redirectUri)}`;
    res.redirect(installUrl);
});

// Route 2 : Shopify renvoie le code temporaire ici et on l'échange contre le vrai token permanent
app.get('/auth/callback', async (req, res) => {
    try {
        const { shop, code } = req.query;
        if (!shop || !code) return res.status(400).send('Paramètres shop ou code manquants.');

        const tokenRes = await axios.post(`https://${shop}/admin/oauth/access_token`, {
            client_id: process.env.SHOPIFY_CLIENT_ID,
            client_secret: process.env.SHOPIFY_CLIENT_SECRET,
            code: code
        });

        const accessToken = tokenRes.data.access_token;

        await pool.query(
            `INSERT INTO shop_settings (shop_domain, access_token, updated_at)
             VALUES ($1, $2, NOW())
             ON CONFLICT (shop_domain) DO UPDATE SET access_token = EXCLUDED.access_token, updated_at = NOW()`,
            [shop, accessToken]
        );

        res.send(`<h1>✅ Application connectée avec succès à ${shop} !</h1><p><a href="/vendeur.html">Aller au Portail Vendeur</a></p>`);
    } catch (err) {
        console.error('Erreur OAuth Shopify :', err.response?.data || err.message);
        res.status(500).send('Erreur lors de la connexion à Shopify : ' + (err.response?.data?.error_description || err.message));
    }
});

// Enregistrer un vendeur (Afrique uniquement)
app.post('/api/vendors', async (req, res) => {
    try {
        const { email, shop_name, country_code, payment_method, payout_account } = req.body;
        const code = (country_code || '').toUpperCase();

        if (!AFRICAN_COUNTRIES.includes(code)) {
            return res.status(400).json({ error: 'Seuls les paiements locaux en Afrique sont autorisés.' });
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

// Publier un produit numérique sur Shopify
app.post('/api/products', async (req, res) => {
    try {
        const { vendor_id, title, price, file_url } = req.body;
        const token = await getShopifyToken();
        if (!token) {
            return res.status(401).json({ error: 'Boutique Shopify non connectée. Ouvrez /auth d’abord.' });
        }

        const vendorRes = await pool.query('SELECT * FROM vendors WHERE id = $1', [vendor_id]);
        if (vendorRes.rows.length === 0) {
            return res.status(404).json({ error: 'Vendeur introuvable. Créez votre profil d’abord.' });
        }
        const vendor = vendorRes.rows[0];

        const shopifyUrl = `https://${process.env.SHOPIFY_STORE_DOMAIN}/admin/api/2026-10/products.json`;
        const shopifyResponse = await axios.post(
            shopifyUrl,
            {
                product: {
                    title: title,
                    body_html: `<p>Produit numérique vendu par <strong>${vendor.shop_name}</strong>. Protection acheteur 24h incluse.</p>`,
                    vendor: vendor.shop_name,
                    product_type: 'Produit Numérique',
                    variants: [{ price: String(price), requires_shipping: false, taxable: false }]
                }
            },
            {
                headers: {
                    'X-Shopify-Access-Token': token,
                    'Content-Type': 'application/json'
                }
            }
        );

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
        res.status(500).json({ error: 'Impossible de publier sur Shopify : ' + (err.response?.data?.errors || err.message) });
    }
});

app.get('/', (req, res) => {
    res.redirect('/vendeur.html');
});

const PORT = process.env.PORT || 3000;
initDatabase().then(() => {
    app.listen(PORT, () => {
        console.log(`✅ Serveur démarré sur le port ${PORT}`);
    });
});