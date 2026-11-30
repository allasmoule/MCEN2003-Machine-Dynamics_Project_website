<?php
// One student's activity: latest answer for every question part, then the full timeline.
require_once __DIR__ . '/../includes/config.php';
require_once __DIR__ . '/../includes/functions.php';
require_once __DIR__ . '/../includes/admin_ui.php';

require_admin();
require_once __DIR__ . '/../includes/db.php';
$pdo = db();

$id = (int)($_GET['id'] ?? 0);
$st = $pdo->prepare('SELECT id, name, email, student_id, created_at FROM users WHERE id = ?');
$st->execute([$id]);
$stu = $st->fetch();
if (!$stu) {
    http_response_code(404);
    admin_page_start('Student not found', 'students', 'index.php', 'All students');
    echo '<div class="empty">This student does not exist.</div>';
    admin_page_end();
    exit;
}

$es = $pdo->prepare('SELECT s.name FROM enrollments e JOIN subjects s ON s.id = e.subject_id WHERE e.user_id = ? ORDER BY e.created_at');
$es->execute([$id]);
$subjectNames = implode(', ', array_column($es->fetchAll(), 'name'));

$tutTitles = [];
foreach ($pdo->query('SELECT id, title FROM tutorials')->fetchAll() as $t) $tutTitles[(string)$t['id']] = $t['title'];
$tutName = function ($tid) use ($tutTitles) {
    return $tutTitles[(string)$tid] ?? ($tid ? 'Tutorial ' . $tid : 'Tutorial');
};

$all = $pdo->prepare('SELECT * FROM student_activity WHERE user_id = ? ORDER BY id ASC');
$all->execute([$id]);
$rows = $all->fetchAll();

// Work out stats and the latest answer for each tutorial / question / part.
$logins = 0; $answers = 0; $correct = 0; $lastActive = null;
$parts = [];   // key => ['latest'=>row, 'count'=>n, 'first'=>result]
$groups = [];  // question key => ['tutorial_id','code','title','parts'=>[key...]]
foreach ($rows as $r) {
    $lastActive = $r['created_at'];
    if ($r['kind'] === 'login' || $r['kind'] === 'signup') { $logins++; continue; }
    if ($r['kind'] !== 'answer') continue;
    $answers++;
    if ($r['result'] === 'correct') $correct++;
    $qk = $r['tutorial_id'] . '|' . $r['question_key'];
    $pk = $qk . '|' . $r['part_index'];
    if (!isset($groups[$qk])) $groups[$qk] = ['tutorial_id' => $r['tutorial_id'], 'code' => $r['question_code'], 'title' => $r['question_title'], 'parts' => []];
    if (!isset($parts[$pk])) { $parts[$pk] = ['latest' => $r, 'count' => 0, 'first' => null]; $groups[$qk]['parts'][] = $pk; }
    $parts[$pk]['latest'] = $r;
    $parts[$pk]['count']++;
    if ((int)$r['first_try'] === 1 && $parts[$pk]['first'] === null) $parts[$pk]['first'] = $r['result'];
}
uasort($groups, function ($a, $b) { return strnatcmp($a['tutorial_id'] . $a['code'], $b['tutorial_id'] . $b['code']); });

$pill = function ($r) {
    if ($r === 'correct') return '<span class="pill pill-ok">Correct</span>';
    if ($r === 'wrong') return '<span class="pill pill-bad">Wrong</span>';
    return '<span style="color:#94A3B8">—</span>';
};
$pct = $answers ? round($correct / $answers * 100) : 0;

admin_page_start((string)$stu['name'], 'students', 'index.php', 'All students');
?>
<div class="stat-grid">
  <div class="card stat"><div class="meta">Student ID</div><div class="stat-v"><?= h((string)($stu['student_id'] ?: $stu['email'])) ?></div></div>
  <div class="card stat"><div class="meta">Name</div><div class="stat-v"><?= h((string)$stu['name']) ?></div></div>
  <div class="card stat"><div class="meta">Answers checked</div><div class="stat-v"><?= $answers ?> <small class="meta">(<?= $pct ?>% correct)</small></div></div>
  <div class="card stat"><div class="meta">Logins</div><div class="stat-v"><?= $logins ?></div></div>
  <div class="card stat"><div class="meta">Last active</div><div class="stat-v" style="font-size:14px"><?= h((string)($lastActive ?: '—')) ?></div></div>
  <div class="card stat"><div class="meta">Registered</div><div class="stat-v" style="font-size:14px"><?= h((string)$stu['created_at']) ?></div></div>
  <div class="card stat"><div class="meta">Subjects</div><div class="stat-v" style="font-size:14px"><?= h($subjectNames ?: '—') ?></div></div>
</div>

<h2 class="sec-h">Question answers</h2>
<?php if (!$groups): ?>
  <div class="empty">This student has not checked any answers yet.</div>
<?php endif; ?>
<?php foreach ($groups as $g):
    $done = 0; foreach ($g['parts'] as $pk) if ($parts[$pk]['latest']['result'] === 'correct') $done++; ?>
<div class="card" style="margin-bottom:16px">
  <div style="display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:10px">
    <div><span class="code-chip"><?= h((string)$g['code']) ?></span> <strong><?= h((string)$g['title']) ?></strong>
      <div class="meta" style="margin-top:4px"><?= h($tutName($g['tutorial_id'])) ?></div></div>
    <div class="meta"><?= $done ?> of <?= count($g['parts']) ?> part<?= count($g['parts']) === 1 ? '' : 's' ?> correct now</div>
  </div>
  <table>
    <thead><tr><th>Part</th><th>Latest answer</th><th>Result</th><th>First try</th><th>Attempts</th><th>When</th></tr></thead>
    <tbody>
    <?php foreach ($g['parts'] as $pk): $p = $parts[$pk]; $l = $p['latest']; ?>
      <tr>
        <td><?= h((string)($l['part_label'] ?: 'Part ' . ((int)$l['part_index'] + 1))) ?></td>
        <td><code><?= h((string)$l['answer']) ?></code></td>
        <td><?= $pill($l['result']) ?></td>
        <td><?= $pill($p['first']) ?></td>
        <td><?= (int)$p['count'] ?></td>
        <td><?= h((string)$l['created_at']) ?></td>
      </tr>
    <?php endforeach; ?>
    </tbody>
  </table>
</div>
<?php endforeach; ?>

<h2 class="sec-h">Activity timeline</h2>
<div class="card">
<?php if (!$rows): ?>
  <div class="empty">No activity yet.</div>
<?php else: ?>
  <table>
    <thead><tr><th style="width:170px">Time</th><th>Activity</th></tr></thead>
    <tbody>
    <?php foreach (array_slice(array_reverse($rows), 0, 300) as $e): ?>
      <tr>
        <td class="meta"><?= h((string)$e['created_at']) ?></td>
        <td><?php
          if ($e['kind'] === 'signup') echo 'Signed up with Student ID';
          elseif ($e['kind'] === 'login') echo 'Logged in' . ($e['question_title'] ? ' &middot; ' . h((string)$e['question_title']) : '');
          elseif ($e['kind'] === 'answer') echo h((string)$e['question_code']) . ' ' . h((string)$e['part_label']) . ' &rarr; <code>' . h((string)$e['answer']) . '</code> ' . $pill($e['result']);
          else echo h((string)$e['kind']);
        ?></td>
      </tr>
    <?php endforeach; ?>
    </tbody>
  </table>
<?php endif; ?>
</div>
<?php admin_page_end(); ?>
