<?php
// The logged-in student's own portal data: profile, enrolled subjects with
// per-tutorial progress and question-wise answers, and recent activity.
// Students see only their own answers and right/wrong — never the solutions.
// Same JSON shape as GET /api/portal.php in server.js.
require_once __DIR__ . '/../includes/functions.php';
require_once __DIR__ . '/../includes/config.php';

start_app_session();
if (empty($_SESSION['user_id']) || !empty($_SESSION['is_admin'])) {
    json_response(['error' => 'Please log in with your Student ID.'], 401);
}

require_once __DIR__ . '/../includes/db.php';
$pdo = db();
$uid = (int)$_SESSION['user_id'];

$st = $pdo->prepare('SELECT id, name, student_id, created_at FROM users WHERE id = ?');
$st->execute([$uid]);
$user = $st->fetch();
if (!$user) json_response(['error' => 'Account not found. Please log in again.'], 401);

$st = $pdo->prepare('SELECT s.id, s.slug, s.name, s.institution, e.created_at AS enrolled_at
    FROM enrollments e JOIN subjects s ON s.id = e.subject_id WHERE e.user_id = ? ORDER BY e.created_at ASC, s.id ASC');
$st->execute([$uid]);
$subjects = $st->fetchAll();

// Latest answer per tutorial / question / part, attempt count, first-try result.
$st = $pdo->prepare("SELECT * FROM student_activity WHERE user_id = ? AND kind = 'answer' ORDER BY id ASC");
$st->execute([$uid]);
$parts = []; // "tut|qkey|part" => [latest row, count, first]
foreach ($st->fetchAll() as $r) {
    $k = $r['tutorial_id'] . '|' . $r['question_key'] . '|' . $r['part_index'];
    if (!isset($parts[$k])) $parts[$k] = ['row' => $r, 'cnt' => 0, 'first' => null];
    $parts[$k]['row'] = $r;
    $parts[$k]['cnt']++;
    if ((int)$r['first_try'] === 1 && $parts[$k]['first'] === null) $parts[$k]['first'] = $r['result'];
}

$totalParts = 0; $totalCorrect = 0; $totalAnswers = 0;
$outSubjects = [];
$tq = $pdo->prepare('SELECT id, slug, title, description FROM tutorials WHERE subject_id = ? ORDER BY sort_order ASC, id ASC');
$qq = $pdo->prepare('SELECT q_key, code, title, parts_json FROM questions WHERE tutorial_id = ? ORDER BY sort_order ASC, id ASC');
foreach ($subjects as $s) {
    $tq->execute([(int)$s['id']]);
    $tutorials = [];
    foreach ($tq->fetchAll() as $t) {
        $qq->execute([(int)$t['id']]);
        $qs = $qq->fetchAll();
        $pCount = 0; $pCorrect = 0; $attempts = 0; $tried = 0;
        $questions = [];
        foreach ($qs as $q) {
            $partList = json_decode((string)$q['parts_json'], true) ?: [];
            $outParts = []; $done = 0; $qTried = false;
            foreach ($partList as $i => $p) {
                $k = $t['id'] . '|' . $q['q_key'] . '|' . $i;
                $label = $p['label'] ?? ('Part ' . ($i + 1));
                $pCount++;
                if (isset($parts[$k])) {
                    $r = $parts[$k]['row'];
                    $qTried = true;
                    $attempts += $parts[$k]['cnt'];
                    if ($r['result'] === 'correct') { $pCorrect++; $done++; }
                    $outParts[] = ['label' => $label, 'answer' => $r['answer'], 'result' => $r['result'],
                        'first' => $parts[$k]['first'], 'attempts' => $parts[$k]['cnt'], 'when' => $r['created_at']];
                } else {
                    $outParts[] = ['label' => $label, 'answer' => null, 'result' => null, 'first' => null, 'attempts' => 0, 'when' => null];
                }
            }
            if ($qTried) $tried++;
            $questions[] = ['code' => $q['code'], 'title' => $q['title'], 'parts' => $outParts,
                'correct' => $done, 'total' => count($outParts), 'tried' => $qTried];
        }
        $totalParts += $pCount; $totalCorrect += $pCorrect; $totalAnswers += $attempts;
        $tutorials[] = [
            'id' => (int)$t['id'], 'slug' => $t['slug'], 'title' => $t['title'], 'description' => $t['description'],
            'questions_total' => count($qs), 'questions_tried' => $tried,
            'parts_total' => $pCount, 'parts_correct' => $pCorrect, 'answers' => $attempts,
            'percent' => $pCount ? (int)round($pCorrect / $pCount * 100) : 0,
            'questions' => $questions,
        ];
    }
    $outSubjects[] = ['id' => (int)$s['id'], 'slug' => $s['slug'], 'name' => $s['name'], 'institution' => $s['institution'],
        'enrolled_at' => $s['enrolled_at'], 'tutorials' => $tutorials];
}

$tutTitles = [];
foreach ($pdo->query('SELECT id, title FROM tutorials')->fetchAll() as $t) $tutTitles[(string)$t['id']] = $t['title'];
$st = $pdo->prepare('SELECT kind, tutorial_id, question_code, question_title, part_label, answer, result, created_at
    FROM student_activity WHERE user_id = ? ORDER BY id DESC LIMIT 100');
$st->execute([$uid]);
$activity = [];
$logins = 0;
foreach ($st->fetchAll() as $a) {
    $isAnswer = $a['kind'] === 'answer';
    $activity[] = ['kind' => $a['kind'], 'when' => $a['created_at'], 'result' => $a['result'], 'answer' => $a['answer'],
        'question' => $isAnswer ? $a['question_code'] : null, 'part' => $a['part_label'],
        'tutorial' => $isAnswer ? ($tutTitles[(string)$a['tutorial_id']] ?? null) : null,
        'subject' => $isAnswer ? null : $a['question_title']];
}
$st = $pdo->prepare("SELECT COUNT(*) FROM student_activity WHERE user_id = ? AND kind IN ('login','signup')");
$st->execute([$uid]);
$logins = (int)$st->fetchColumn();

$needsName = ($user['name'] === '' || $user['name'] === 'Student ' . $user['student_id']);
json_response([
    'user' => ['id' => (int)$user['id'], 'name' => $user['name'], 'student_id' => $user['student_id'],
        'created_at' => $user['created_at'], 'needs_name' => $needsName],
    'stats' => ['parts_total' => $totalParts, 'parts_correct' => $totalCorrect, 'answers' => $totalAnswers, 'logins' => $logins,
        'percent' => $totalParts ? (int)round($totalCorrect / $totalParts * 100) : 0],
    'subjects' => $outSubjects,
    'activity' => $activity,
]);
