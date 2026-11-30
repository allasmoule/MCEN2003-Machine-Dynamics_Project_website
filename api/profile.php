<?php
// The student's own name, asked for after their first Student ID login.
require_once __DIR__ . '/../includes/functions.php';
require_once __DIR__ . '/../includes/config.php';

start_app_session();

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    json_response(['error' => 'Method not allowed'], 405);
}
if (empty($_SESSION['user_id']) || !empty($_SESSION['is_admin'])) {
    json_response(['error' => 'Please log in with your Student ID first.'], 401);
}

$body = read_json_body();
$name = trim(preg_replace('/\s+/u', ' ', (string)($body['name'] ?? '')));
$len = function_exists('mb_strlen') ? mb_strlen($name) : strlen($name);
if ($len < 2 || $len > 80) {
    json_response(['error' => 'Please enter your name (2–80 characters).'], 422);
}

require_once __DIR__ . '/../includes/db.php';
db()->prepare('UPDATE users SET name = ? WHERE id = ?')->execute([$name, (int)$_SESSION['user_id']]);
$_SESSION['user_name'] = $name;

json_response(['ok' => true, 'user' => ['id' => (int)$_SESSION['user_id'], 'name' => $name]]);
