require('dotenv').config();
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const crypto = require('crypto');
const { Pool } = require('pg');

const app = express();
app.use(cors());

app.use(express.json({
    verify: (req, res, buf) => {
        req.rawBody = buf;
    }
}));
app.use(express.static('public'));

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

const PAYOUT_CURRENCY = 'TRX';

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
                payment_method VARCHAR(50) DEFAULT 'FAUCETPAY',
                payout_account VARCHAR(255) NOT NULL,
                faucetpay_email VARCHAR(255),
                balance NUMERIC(12,4) DEFAULT 0.0000,
                currency VARCHAR(10) DEFAULT 'TRX',
                commission_rate NUMERIC(5,2) DEFAULT 10.00,
                created_at TIMESTAMP DEFAULT NOW()
            );

            ALTER TABLE vendors ADD COLUMN IF NOT EXISTS faucetpay_email VARCHAR(255);
            ALTER TABLE vendors ADD COLUMN IF NOT EXISTS balance NUMERIC(12,4) DEFAULT 0.0000;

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

// Convertit un montant en unité FaucetPay (1 TRX = 100,000,000)
function toFaucetPayAmount(amount) {
    const num = Number(amount);
    const scaled = Math.round(num * 100000000);
    return Math.max(1, scaled);
}

// Envoi automatique en TRX sur FaucetPay
async function sendFaucetPayPayout(order, vendor) {
    const recipient = (vendor.faucetpay_email || vendor.payout_account || '').trim();
    const fpAmount = toFaucetPayAmount(order.net_payout_amount);

    if (!process.env.FAUCETPAY_API_KEY) {
        throw new Error('FAUCETPAY_API_KEY manquant dans les variables Railway');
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

    throw new Error(response.data?.message || 'Échec du transfert FaucetPay');
}

// Approuve une commande (clic client ou auto 24h), crédite le solde vendeur et envoie automatiquement sur FaucetPay en TRX
async function approveAndPayOrder(orderId, autoApproved = false) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const orderRes = await client.query(
            `SELECT e.*, v.faucetpay_email, v.payout_account, v.balance
             FROM escrow_orders e
             JOIN vendors v ON e.vendor_id = v.id
             WHERE e.id = $1 FOR UPDATE`,
            [orderId]
        );

        if (orderRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return { ok: false, error: 'Commande introuvable' };
        }

        const order = orderRes.rows[0];

        if (order.status === 'PAID_FAUCETPAY') {
            await client.query('COMMIT');
            return { ok: true, alreadyPaid: true, order };
        }

        const netAmount = Number(order.net_payout_amount);

        // 1. Créditer la somme dans le solde du vendeur
        await client.query(
            'UPDATE vendors SET balance = COALESCE(balance, 0) + $1 WHERE id = $2',
            [netAmount, order.vendor_id]
        );

        await client.query(
            `UPDATE escrow_orders
             SET status = 'APPROVED_CREDITED', validated_at = COALESCE(validated_at, NOW())
             WHERE id = $1`,
            [order.id]
        );

        await client.query('COMMIT');

        // 2. Envoyer automatiquement vers FaucetPay en TRX et débiter le solde une fois confirmé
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
            return { ok: true, paid: true, payoutRef };
        } catch (payoutErr) {
            console.error(`Solde crédité mais envoi FaucetPay en attente pour commande ${order.id} :`, payoutErr.message);
            await pool.query(
                `UPDATE escrow_orders
                 SET status = 'PAYOUT_FAILED', payout_reference = $1
                 WHERE id = $2`,
                [payoutErr.message.slice(0, 250), order.id]
            );
            return { ok: true, credited: true, payoutError: payoutErr.message };
        }
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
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
        const { email, shop_name, country_code, payout_account, faucetpay_email } = req.body;
        const code = (country_code || '').toUpperCase();
        const fpEmail = (faucetpay_email || payout_account || '').trim();

        if (!AFRICAN_COUNTRIES.includes(code)) {
            return res.status(400).json({ error: 'Code pays non pris en charge.' });
        }

        if (!fpEmail) {
            return res.status(400).json({ error: 'L’adresse email FaucetPay est obligatoire.' });
        }

        const result = await pool.query(
            `INSERT INTO vendors (email, shop_name, country_code, payment_method, payout_account, faucetpay_email, currency)
             VALUES ($1, $2, $3, 'FAUCETPAY', $4, $4, 'TRX')
             ON CONFLICT (email) DO UPDATE SET
                shop_name = EXCLUDED.shop_name,
                country_code = EXCLUDED.country_code,
                payment_method = 'FAUCETPAY',
                payout_account = EXCLUDED.payout_account,
                faucetpay_email = EXCLUDED.faucetpay_email,
                currency = 'TRX'
             RETURNING *`,
            [email, shop_name, code, fpEmail]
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

function verifyShopifyWebhook(req) {
    const hmacHeader = req.get('X-Shopify-Hmac-Sha256');
    if (!hmacHeader || !process.env.SHOPIFY_CLIENT_SECRET || !req.rawBody) return false;
    const generatedHash = crypto
        .createHmac('sha256', process.env.SHOPIFY_CLIENT_SECRET)
        .update(req.rawBody)
        .digest('base64');
    return crypto.timingSafeEqual(Buffer.from(generatedHash), Buffer.from(hmacHeader));
}

app.post('/webhooks/orders-paid', async (req, res) => {
    try {
        if (!verifyShopifyWebhook(req)) {
            console.warn('Webhook Shopify rejeté : signature HMAC invalide');
            return res.status(401).send('Signature invalide');
        }

        const order = req.body;
        const shopifyOrderId = String(order.id);
        const customerEmail = order.email || order.contact_email || 'client@inconnu.com';

        for (const item of order.line_items || []) {
            const shopifyProductId = String(item.product_id);
            const prodRes = await pool.query(
                `SELECT p.*, v.commission_rate FROM products p
                 JOIN vendors v ON p.vendor_id = v.id
                 WHERE p.shopify_product_id = $1`,
                [shopifyProductId]
            );

            if (prodRes.rows.length > 0) {
                const product = prodRes.rows[0];
                const grossAmount = Number(item.price) * Number(item.quantity || 1);
                const rate = Number(product.commission_rate || 10);
                const commissionAmount = Number(((grossAmount * rate) / 100).toFixed(4));
                const netPayoutAmount = Number((grossAmount - commissionAmount).toFixed(4));
                const downloadToken = crypto.randomBytes(24).toString('hex');
                const validationDeadline = new Date(Date.now() + 24 * 60 * 60 * 1000);

                await pool.query(
                    `INSERT INTO escrow_orders
                     (shopify_order_id, product_id, vendor_id, customer_email, gross_amount, commission_amount, net_payout_amount, download_token, status, validation_deadline)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PENDING_VALIDATION', $9)
                     ON CONFLICT (shopify_order_id) DO NOTHING`,
                    [shopifyOrderId, product.id, product.vendor_id, customerEmail, grossAmount, commissionAmount, netPayoutAmount, downloadToken, validationDeadline]
                );

                console.log(`Commande ${shopifyOrderId} créée. Lien produit/approbation : ${process.env.APP_BASE_URL}/download/${downloadToken}`);
            }
        }

        res.status(200).send('OK');
    } catch (err) {
        console.error('Erreur webhook orders/paid :', err.message);
        res.status(500).send('Erreur serveur');
    }
});

// Page client : consulter le produit et cliquer sur "Approuver la commande"
app.get('/download/:token', async (req, res) => {
    try {
        const resOrder = await pool.query(
            `SELECT e.*, p.title, p.file_url, v.shop_name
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
        const isApprovedOrPaid = order.status !== 'PENDING_VALIDATION';

        res.send(`
            <!DOCTYPE html>
            <html lang="fr">
            <head>
                <meta charset="UTF-8">
                <meta name="viewport" content="width=device-width, initial-scale=1.0">
                <title>Produit & Approbation - ${order.title}</title>
                <style>
                    body { font-family: system-ui, sans-serif; background: #f4f6f9; padding: 30px; color: #1f2937; }
                    .card { max-width: 580px; margin: 0 auto; background: white; padding: 30px; border-radius: 12px; box-shadow: 0 4px 12px rgba(0,0,0,0.08); }
                    .btn { display: inline-block; padding: 12px 20px; background: #059669; color: white; text-decoration: none; border-radius: 6px; font-weight: bold; border: none; cursor: pointer; font-size: 1rem; margin-top: 12px; }
                    .btn-blue { background: #2563eb; }
                    .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 0.85rem; background: #fef3c7; color: #92400e; }
                    .badge-ok { background: #d1fae5; color: #065f46; }
                </style>
            </head>
            <body>
                <div class="card">
                    <h1>Votre produit numérique est prêt</h1>
                    <p><strong>Produit :</strong> ${order.title}</p>
                    <p><strong>Vendeur :</strong> ${order.shop_name}</p>
                    <p><strong>Statut :</strong> <span class="badge ${isApprovedOrPaid ? 'badge-ok' : ''}">${order.status}</span></p>
                    <a class="btn" href="${order.file_url}" target="_blank">Voir / Télécharger le produit</a>
                    <hr style="margin: 24px 0; border: 0; border-top: 1px solid #e5e7eb;">
                    ${isApprovedOrPaid
                        ? `<p>Commande approuvée. Le montant est crédité au vendeur et envoyé automatiquement sur FaucetPay${order.payout_reference ? ` (Réf : <strong>${order.payout_reference}</strong>)` : ''}.</p>`
                        : `<p>Consultez le produit ci-dessus. En cliquant sur <strong>Approuver la commande</strong>, la somme est ajoutée au solde du vendeur et envoyée automatiquement sur FaucetPay. Sans action de votre part, la commande sera approuvée automatiquement après 24h.</p>
                           <form method="POST" action="/download/${order.download_token}/confirm">
                               <button type="submit" class="btn btn-blue">Approuver la commande</button>
                           </form>`
                    }
                </div>
            </body>
            </html>
        `);
    } catch (err) {
        res.status(500).send('Erreur : ' + err.message);
    }
});

// Clic client sur "Approuver la commande" -> solde vendeur + envoi automatique FaucetPay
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

// Approbation automatique après 24h + crédit solde + envoi FaucetPay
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
    res.redirect('/vendeur.html');
});

const PORT = process.env.PORT || 3000;
initDatabase().then(() => {
    app.listen(PORT, () => {
        console.log(`Serveur demarre sur le port ${PORT}`);
    });
});