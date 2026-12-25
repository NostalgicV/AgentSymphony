export function compareTaskOrder(a, b) {
  const orderOf = task => Number.isSafeInteger(task.boardOrder) ? task.boardOrder : Infinity;
  const first = orderOf(a);
  const second = orderOf(b);
  return first === second ? 0 : first < second ? -1 : 1;
}
