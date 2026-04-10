// db.js
const sqlite3 = require('sqlite3').verbose();
const path = require('path');

const dbPath = path.join(__dirname, 'mrcoach_bot.db');
const db = new sqlite3.Database(dbPath);

// Enable WAL mode for high concurrency (better performance for 100+ messages)
db.run('PRAGMA journal_mode = WAL');
db.run('PRAGMA busy_timeout = 5000'); // Wait up to 5s if DB is locked

function run(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) return reject(err);
      resolve(this);
    });
  });
}

function get(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) return reject(err);
      resolve(row);
    });
  });
}

function all(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) return reject(err);
      resolve(rows);
    });
  });
}

async function init() {
  await run(`
    CREATE TABLE IF NOT EXISTS admin_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL
    );
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      wa_id TEXT UNIQUE NOT NULL,
      phone TEXT,
      name TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_code TEXT UNIQUE NOT NULL,
      customer_id INTEGER NOT NULL,
      total REAL NOT NULL,
      payment_method TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      address TEXT,
      pincode TEXT,
      tracking_code TEXT,
      invoice_no TEXT,
      invoice_pdf TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY(customer_id) REFERENCES customers(id)
    );
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL,
      product_id TEXT NOT NULL,
      name TEXT NOT NULL,
      qty INTEGER NOT NULL,
      price REAL NOT NULL,
      line_total REAL NOT NULL,
      FOREIGN KEY(order_id) REFERENCES orders(id)
    );
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      wa_id TEXT UNIQUE NOT NULL,
      state_json TEXT NOT NULL,
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      price REAL NOT NULL,
      stock INTEGER DEFAULT 0,
      active INTEGER DEFAULT 1
    );
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS client_leads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      wa_id TEXT NOT NULL,
      name TEXT,
      gender TEXT,
      service_type TEXT,
      specialization TEXT,
      phone TEXT,
      location TEXT,
      pincode TEXT,
      goal TEXT,
      status TEXT DEFAULT 'PENDING',
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS coach_leads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      wa_id TEXT NOT NULL,
      name TEXT,
      phone TEXT,
      city TEXT,
      specialization TEXT,
      experience TEXT,
      status TEXT DEFAULT 'PENDING',
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // Migration: Ensure status and gender columns exist in existing tables
  try { await run('ALTER TABLE client_leads ADD COLUMN status TEXT DEFAULT "PENDING"'); } catch (e) { }
  try { await run('ALTER TABLE client_leads ADD COLUMN gender TEXT'); } catch (e) { }
  try { await run('ALTER TABLE client_leads ADD COLUMN service_type TEXT'); } catch (e) { }
  try { await run('ALTER TABLE client_leads ADD COLUMN specialization TEXT'); } catch (e) { }
  try { await run('ALTER TABLE coach_leads ADD COLUMN status TEXT DEFAULT "PENDING"'); } catch (e) { }
  try { await run('ALTER TABLE coach_leads ADD COLUMN phone TEXT'); } catch (e) { }
  try { await run('ALTER TABLE client_leads ADD COLUMN pincode TEXT'); } catch (e) { }
}

module.exports = {
  db,
  run,
  get,
  all,
  init
};
