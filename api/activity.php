<?php
// Answers a student checks in the workbook. The workbook marks each part
// correct/wrong itself; this records what was entered and the result.
require_once __DIR__ . '/../includes/functions.php';
require_once __DIR__ . '/../includes/config.php';

start_app_session();

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    json_response(['error' => 'Method not allowed'], 405);
}
if (empty($_SESSION['user_id']) || !empty($_SESSION['is_admin'])) {
    json_response(['ok' => false, 'skipped' => true]);
}

$body = read_json_body();
$clip = function ($v, int $n) {
    if ($v === null) return null;
    $s = (string)$v;
    return function_exists('mb_substr') ? mb_substr($s, 0, $n) : substr($s, 0, $n);
};
$q = is_array($body['question'] ?? null) ? $body['question'] : [];
$attempts = is_array($body['attempts'] ?? null) ? array_slice($body['attempts'], 0, 30) : [];

require_once __DIR__ . '/../includes/db.php';
$pdo = db();
foreach ($attempts as $a) {
    if (!is_array($a) || !isset($a['answer']) || trim((string)$a['answer']) === '') continue;
    log_activity($pdo, (int)$_SESSION['user_id'], 'answer', [
        'tutorial_id' => $clip($body['tutorial_id'] ?? null, 40),
        'question_key' => $clip($q['id'] ?? null, 60),
        'question_code' => $clip($q['code'] ?? null, 40),
        'question_title' => $clip($q['title'] ?? null, 300),
        'part_index' => isset($a['part']) && is_int($a['part']) ? $a['part'] : null,
        'part_label' => $clip($a['label'] ?? null, 300),
        'answer' => $clip($a['answer'], 500),
        'result' => ($a['result'] ?? '') === 'correct' ? 'correct' : 'wrong',
        'first_try' => !empty($a['first']),
    ]);
}

json_response(['ok' => true]);
