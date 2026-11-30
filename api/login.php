<?php
// Student ID login: an unknown ID is signed up on the spot, a known ID is
// logged back in to its account. The admin code (ADMIN_CODE) opens the admin panel.
require_once __DIR__ . '/../includes/functions.php';
require_once __DIR__ . '/../includes/config.php';

start_app_session();

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    json_response(['error' => 'Method not allowed'], 405);
}

$body = read_json_body();
$studentId = strtoupper(trim((string)($body['student_id'] ?? '')));

if ($studentId === '') {
    json_response(['error' => 'Please enter your Student ID.'], 422);
}

if (hash_equals((string)ADMIN_CODE, $studentId)) {
    session_regenerate_id(true);
    $_SESSION['is_admin'] = true;
    $_SESSION['user_id'] = 999;
    $_SESSION['user_name'] = 'Dr. Raju Ahamed';
    $_SESSION['user_email'] = 'admin';
    json_response(['ok' => true, 'admin' => true]);
}

if (!preg_match('/^[A-Z0-9-]{3,20}$/', $studentId)) {
    json_response(['error' => 'Student ID should be 3–20 letters or numbers.'], 422);
}

require_once __DIR__ . '/../includes/db.php';
$pdo = db();

// Students pick a subject at login; it is saved as an enrolment.
$subjKey = trim((string)($body['subject'] ?? ''));
$subject = null;
if ($subjKey !== '') {
    $s = $pdo->prepare('SELECT id, slug, name FROM subjects WHERE slug = ? OR CAST(id AS CHAR) = ?');
    $s->execute([$subjKey, $subjKey]);
    $subject = $s->fetch() ?: null;
}
if (!$subject) {
    json_response(['error' => 'Please select your subject.'], 422);
}

$stmt = $pdo->prepare('SELECT id, name FROM users WHERE student_id = ?');
$stmt->execute([$studentId]);
$user = $stmt->fetch();
$created = false;

if (!$user) {
    $name = 'Student ' . $studentId;
    $ins = $pdo->prepare('INSERT INTO users (name, email, phone, batch, password_hash, student_id) VALUES (?, ?, ?, ?, ?, ?)');
    $ins->execute([$name, strtolower($studentId) . '@student.id', '', '', '', $studentId]);
    $user = ['id' => (int)$pdo->lastInsertId(), 'name' => $name];
    $created = true;
}

session_regenerate_id(true);
unset($_SESSION['is_admin']);
$_SESSION['user_id'] = (int)$user['id'];
$_SESSION['user_name'] = $user['name'];
$_SESSION['user_email'] = $studentId;

$exists = $pdo->prepare('SELECT 1 FROM enrollments WHERE user_id = ? AND subject_id = ?');
$exists->execute([(int)$user['id'], (int)$subject['id']]);
if (!$exists->fetchColumn()) {
    $pdo->prepare('INSERT INTO enrollments (user_id, subject_id) VALUES (?, ?)')->execute([(int)$user['id'], (int)$subject['id']]);
}
log_activity($pdo, (int)$user['id'], $created ? 'signup' : 'login', ['question_title' => $subject['name']]);

// A student who has not given a name yet still has the placeholder "Student <ID>".
$needsName = ($user['name'] === '' || $user['name'] === 'Student ' . $studentId);

json_response(['ok' => true, 'created' => $created, 'needs_name' => $needsName,
    'subject' => ['id' => (int)$subject['id'], 'slug' => $subject['slug'], 'name' => $subject['name']],
    'user' => ['id' => (int)$user['id'], 'name' => $user['name'], 'student_id' => $studentId]]);
