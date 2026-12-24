/* DATABASE */

const DB_PATH = path.join(__dirname, "data", "premium.db");

// Create database folder automatically
const DB_DIR = path.dirname(DB_PATH);

fs.mkdirSync(DB_DIR, {
  recursive: true
});

console.log("Database location:", DB_PATH);

const db = new Database(DB_PATH);

db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
