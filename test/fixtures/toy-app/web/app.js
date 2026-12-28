async function greet() {
  const res = await fetch('/api/hello');
  const body = await res.json();
  document.getElementById('o').textContent = body.hello;
}

function unused() {
  return 'unused';
}

document.getElementById('b').addEventListener('click', greet);
