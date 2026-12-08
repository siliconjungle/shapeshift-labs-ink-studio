const leafSize = 16;
const empty = Object.freeze([]);
const unchanged = Object.freeze({ added: empty, removed: empty, updated: empty });

function sameBounds(a, b) {
  return a.min.every((value, axis) => value === b.min[axis] && a.max[axis] === b.max[axis]);
}

function samePlanes(a, b) {
  return a === b || !!a && !!b && a.length === b.length &&
    a.every((plane, i) => plane.every((value, j) => value === b[i][j]));
}

function sameDefinition(a, b) {
  if (a === b) return true;
  const subjects = a.subjects ?? empty, nextSubjects = b.subjects ?? empty;
  return a.layer === b.layer && sameBounds(a.bounds, b.bounds) &&
    subjects.length === nextSubjects.length && subjects.every((id, i) => id === nextSubjects[i]) &&
    a.levels.length === b.levels.length && a.levels.every((level, i) => {
      const next = b.levels[i];
      return level.id === next.id && level.revision === next.revision && level.splats === next.splats &&
        level.error === next.error && level.maxDistance === next.maxDistance;
    });
}

function buildTree(rows, indices, start, end) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let at = start; at < end; at++) {
    const box = rows[indices[at]].bounds;
    for (let axis = 0; axis < 3; axis++) {
      min[axis] = Math.min(min[axis], box.min[axis]);
      max[axis] = Math.max(max[axis], box.max[axis]);
    }
  }
  const bounds = { min, max };
  if (end - start <= leafSize) return { bounds, start, end };
  const extent = max.map((value, axis) => value - min[axis]);
  const axis = extent.indexOf(Math.max(...extent));
  const pivot = min[axis] * .5 + max[axis] * .5;
  let middle = start;
  for (let at = start; at < end; at++) {
    const box = rows[indices[at]].bounds;
    if (box.min[axis] * .5 + box.max[axis] * .5 < pivot) {
      const index = indices[at];
      indices[at] = indices[middle];
      indices[middle++] = index;
    }
  }
  // Bound tree depth even when all chunk centers coincide.
  if (Math.min(middle - start, end - middle) < (end - start) / 8) middle = (start + end) >>> 1;
  return { bounds, left: buildTree(rows, indices, start, middle), right: buildTree(rows, indices, middle, end) };
}

export function createGaussianChunkInterest(visible) {
  let rows = empty, positions = new Map(), moved = new Set(), tree, indices, treeDirty = true;
  let lastPlanes, lastGuard, publishedRows = empty, publishedPositions = positions;
  let result = empty, members = new Map(), changes = unchanged;

  function replace(next) {
    const nextPositions = new Map(), nextMoved = new Set();
    treeDirty ||= rows.length !== next.length;
    next.forEach((row, i) => {
      nextPositions.set(row.id, i);
      treeDirty ||= rows[i]?.id !== row.id || !sameBounds(rows[i].bounds, row.bounds);
      if (lastPlanes) {
        const previous = publishedRows[publishedPositions.get(row.id)];
        if (!previous || !sameBounds(previous.bounds, row.bounds)) nextMoved.add(i);
      }
    });
    rows = next;
    positions = nextPositions;
    moved = nextMoved;
  }

  function query(planes, guard) {
    if (!planes || !visible) return rows;
    const matched = [];
    if (samePlanes(lastPlanes, planes) && samePlanes(lastGuard, guard)) {
      if (publishedRows === rows) {
        changes = unchanged;
        return result;
      }
      // Keep old matches for untouched bounds. Test only new or moved chunks.
      for (const id of members.keys()) {
        const index = positions.get(id);
        if (index !== undefined && !moved.has(index)) matched.push(index);
      }
      for (const index of moved) if (intersects(rows[index].bounds, false)) matched.push(index);
    } else {
      if (treeDirty) {
        indices = rows.map((_, i) => i);
        tree = rows.length ? buildTree(rows, indices, 0, rows.length) : null;
        treeDirty = false;
      }
      if (tree) visit(tree);
    }
    // Guarded chunks compete for budget in manifest order.
    matched.sort((a, b) => a - b);
    lastPlanes = planes;
    lastGuard = guard;
    if (publishedRows === rows && matched.length === result.length &&
        matched.every((index, i) => rows[index] === result[i])) {
      changes = unchanged;
      return result;
    }
    result = matched.map(index => rows[index]);
    const next = new Map(), added = [], removed = [], updated = [];
    for (const row of result) {
      const previous = members.get(row.id);
      if (!previous) added.push(row.id);
      else if (!sameDefinition(previous, row)) updated.push(row.id);
      next.set(row.id, row);
    }
    for (const id of members.keys()) if (!next.has(id)) removed.push(id);
    members = next;
    publishedRows = rows;
    publishedPositions = positions;
    changes = added.length || removed.length || updated.length ? Object.freeze({
      added: Object.freeze(added), removed: Object.freeze(removed), updated: Object.freeze(updated)
    }) : unchanged;
    return result;

    function intersects(bounds, conservative) {
      return visible(bounds, planes, conservative) || !!guard && visible(bounds, guard, conservative);
    }
    function visit(node) {
      if (!intersects(node.bounds, true)) return;
      if (node.left) {
        visit(node.left);
        visit(node.right);
        return;
      }
      for (let at = node.start; at < node.end; at++) {
        const index = indices[at];
        if (intersects(rows[index].bounds, false)) matched.push(index);
      }
    }
  }

  return { replace, query, changes: () => changes };
}
