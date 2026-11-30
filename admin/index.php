<?php
require_once __DIR__ . '/../includes/config.php';
require_once __DIR__ . '/../includes/functions.php';
require_once __DIR__ . '/../includes/admin_ui.php';

require_admin();

if ($_SERVER['REQUEST_METHOD'] === 'POST' && isset($_POST['delete_id'])) {
    try {
        require_once __DIR__ . '/../includes/db.php';
        $pdo = db();
        $id = (int)$_POST['delete_id'];
        $pdo->prepare('DELETE FROM student_activity WHERE user_id = ?')->execute([$id]);
        $pdo->prepare('DELETE FROM enrollments WHERE user_id = ?')->execute([$id]);
        $pdo->prepare('DELETE FROM users WHERE id = ?')->execute([$id]);
    } catch (Throwable $e) {}
    header('Location: index.php');
    exit;
}

$users = [];
$allSubjects = [];
$subjFilter = (int)($_GET['subject'] ?? 0);
try {
    require_once __DIR__ . '/../includes/db.php';
    $allSubjects = db()->query('SELECT id, name FROM subjects ORDER BY sort_order ASC, id ASC')->fetchAll();
    $st = db()->prepare("
        SELECT u.id, u.name, u.email, u.student_id, u.created_at,
          (SELECT GROUP_CONCAT(s.name) FROM enrollments e JOIN subjects s ON s.id = e.subject_id WHERE e.user_id = u.id) AS subjects,
          (SELECT MAX(a.created_at) FROM student_activity a WHERE a.user_id = u.id) AS last_active,
          (SELECT COUNT(*) FROM student_activity a WHERE a.user_id = u.id AND a.kind = 'answer') AS answers,
          (SELECT COUNT(*) FROM student_activity a WHERE a.user_id = u.id AND a.kind = 'answer' AND a.result = 'correct') AS correct,
          (SELECT COUNT(DISTINCT a.question_key) FROM student_activity a WHERE a.user_id = u.id AND a.kind = 'answer') AS questions
        FROM users u
        " . ($subjFilter ? 'WHERE EXISTS (SELECT 1 FROM enrollments e WHERE e.user_id = u.id AND e.subject_id = ?)' : '') . "
        ORDER BY COALESCE(last_active, u.created_at) DESC, u.id DESC
    ");
    $st->execute($subjFilter ? [$subjFilter] : []);
    $users = $st->fetchAll();
} catch (Throwable $e) {
    $users = [];
}

admin_page_start('Students', 'students');
?>
<div class="toolbar">
  <span class="meta"><?= count($users) ?> <?= $subjFilter ? 'student' . (count($users) === 1 ? '' : 's') . ' in this subject' : 'registered student' . (count($users) === 1 ? '' : 's') ?></span>
  <div style="display:flex;gap:8px;flex-wrap:wrap">
    <form method="get" style="margin:0">
      <select name="subject" onchange="this.form.submit()">
        <option value="">All subjects</option>
        <?php foreach ($allSubjects as $s): ?>
          <option value="<?= (int)$s['id'] ?>"<?= (int)$s['id'] === $subjFilter ? ' selected' : '' ?>><?= h((string)$s['name']) ?></option>
        <?php endforeach; ?>
      </select>
    </form>
    <input type="text" id="search" placeholder="Search Student ID or name&hellip;" style="max-width:260px">
  </div>
</div>

<?php if (!$users): ?>
  <div class="empty"><?= $subjFilter ? 'No students in this subject yet.' : 'No students have signed up yet.' ?></div>
<?php else: ?>
<table id="userTable">
  <thead>
    <tr><th>Student ID</th><th>Name</th><th>Subject</th><th>Questions tried</th><th>Answers checked</th><th>Last active</th><th>Registered</th><th></th></tr>
  </thead>
  <tbody>
    <?php foreach ($users as $u): $link = 'student.php?id=' . (int)$u['id']; ?>
    <tr>
      <td><a class="stu-link" href="<?= $link ?>"><strong><?= h((string)($u['student_id'] ?: $u['email'])) ?></strong></a></td>
      <td><a class="stu-link" href="<?= $link ?>"><?= h((string)$u['name']) ?></a></td>
      <td><?= $u['subjects'] ? h(str_replace(',', ', ', (string)$u['subjects'])) : '<span style="color:#94A3B8">—</span>' ?></td>
      <td><?= (int)$u['questions'] ?></td>
      <td><?= (int)$u['answers'] ? (int)$u['correct'] . ' / ' . (int)$u['answers'] . ' correct' : '<span style="color:#94A3B8">none yet</span>' ?></td>
      <td><?= h((string)($u['last_active'] ?: '—')) ?></td>
      <td><?= h((string)$u['created_at']) ?></td>
      <td class="row-actions">
        <a class="btn btn-outline btn-sm" href="<?= $link ?>">View activity</a>
        <form method="post" onsubmit="return confirm('Delete this student and all of their activity?');">
          <input type="hidden" name="delete_id" value="<?= (int)$u['id'] ?>">
          <button type="submit">Delete</button>
        </form>
      </td>
    </tr>
    <?php endforeach; ?>
  </tbody>
</table>
<?php endif; ?>
<script>
document.getElementById('search') && document.getElementById('search').addEventListener('input', function (e) {
  var q = e.target.value.trim().toLowerCase();
  document.querySelectorAll('#userTable tbody tr').forEach(function (row) {
    row.style.display = row.textContent.toLowerCase().indexOf(q) !== -1 ? '' : 'none';
  });
});
</script>
<?php admin_page_end(); ?>
