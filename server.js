require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');

const app = express();
app.use(cors());
app.use(express.json());

// Connexion à ta base de données Railway
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

// Fonction qui crée automatiquement les 3 tables au démarrage
async function initDatabase() {
    const client = await pool.connect();
    try {
        await client.query(`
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
        console.log('✅ Tables PostgreSQL créées avec succès !');
    } finally {
        client.release();
    }
}

app.get('/', (req, res) => {
    res.send('🚀 Serveur Escrow Afrique connecté à la base de données !');
});

// Route pour vérifier que la base de données répond bien
app.get('/health/db', async (req, res) => {
    try {
        const result = await pool.query('SELECT NOW() AS heure_serveur');
        res.json({ statut: 'Connecté !', base_de_donnees: result.rows[0] });
    } catch (err) {
        res.status(500).json({ statut: 'Erreur', detail: err.message });
    }
});

const PORT = process.env.PORT || 3000;

initDatabase()
    .then(() => {
        app.listen(PORT, () => {
            console.log(`✅ Serveur démarré sur http://localhost:${PORT}`);
        });
    })
    .catch((err) => {
        console.error('❌ Erreur de connexion à Railway :', err.message);
    });