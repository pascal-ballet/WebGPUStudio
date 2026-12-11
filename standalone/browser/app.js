import { fetchAsset, Simulation } from './simulation.js';

const translations = {
  en: {
    loading: 'Initializing WebGPU…', ready: 'Paused', running: 'Running',
    run: 'Run', pause: 'Pause', step: 'Step', reset: 'Reset', steps: 'Steps',
    buffer: 'Buffer', mode: 'View', download: 'Download buffer', preview: 'Simulation preview',
    slice: 'Change Z to inspect a different slice.',
    volume: 'Right-drag to rotate. Scroll to zoom.',
    unavailable: 'WebGPU is unavailable. Use a compatible browser on localhost or HTTPS.',
    noAdapter: 'Could not open a WebGPU device.',
  },
  fr: {
    loading: 'Initialisation de WebGPU…', ready: 'En pause', running: 'En cours',
    run: 'Exécuter', pause: 'Pause', step: 'Un pas', reset: 'Réinitialiser', steps: 'Pas',
    buffer: 'Tampon', mode: 'Vue', download: 'Télécharger le tampon', preview: 'Aperçu de la simulation',
    slice: 'Modifie Z pour afficher une autre coupe.',
    volume: 'Glisse avec le bouton droit pour tourner. Utilise la molette pour zoomer.',
    unavailable: 'WebGPU est indisponible. Utilise un navigateur compatible sur localhost ou HTTPS.',
    noAdapter: 'Impossible d’ouvrir un périphérique WebGPU.',
  },
};

const element = (id) => document.getElementById(id);
const runButton = element('run');
const stepButton = element('step');
const resetButton = element('reset');
const downloadButton = element('download');
const bufferSelect = element('buffer');
const modeSelect = element('mode');
const sliceControl = element('slice');
const input = { x: 0, y: 0, z: 0, button: 0, key: 0 };
let messages = translations.en;
let project;
let simulation;
let preview;
let running = false;
let busy = false;
let frame = null;
let statusError = '';

function showStatus(message, error = false) {
  const status = element('status');
  status.textContent = message;
  status.classList.toggle('error', error);
}

function refreshControls() {
  const isReady = Boolean(simulation);
  runButton.textContent = messages[running ? 'pause' : 'run'];
  runButton.disabled = !isReady;
  stepButton.disabled = !isReady || running || busy;
  resetButton.disabled = !isReady || running || busy;
  downloadButton.disabled = !isReady || running || busy;
  if (isReady) {
    element('steps').textContent = String(simulation.steps);
    if (!statusError) showStatus(messages[running ? 'running' : 'ready']);
  }
}

function reportError(error) {
  running = false;
  statusError = error.message || String(error);
  showStatus(statusError, true);
  refreshControls();
}

function queueFrame() {
  if (!running || frame !== null) return;
  frame = requestAnimationFrame(() => {
    frame = null;
    if (running) void perform(step);
  });
}

async function perform(action) {
  if (!simulation || busy) return;
  busy = true;
  statusError = '';
  refreshControls();
  try {
    await action();
  } catch (error) {
    reportError(error);
  } finally {
    busy = false;
    refreshControls();
    queueFrame();
  }
}

function toggleRun() {
  if (!simulation) return;
  running = !running;
  statusError = '';
  refreshControls();
  queueFrame();
}

function updateMode() {
  const slicing = modeSelect.value === '2d';
  element('slice-label').hidden = !slicing;
  element('view-controls').hidden = !slicing && element('view-label').hidden;
  element('preview-help').textContent = messages[slicing ? 'slice' : 'volume'];
  preview.setMode(modeSelect.value);
}

function setSlice(value) {
  sliceControl.value = String(value);
  const slice = Number(sliceControl.value);
  element('depth').value = String(slice);
  preview.setSlice(slice);
}

function selectBuffer() {
  if (!preview) return;
  const spec = project.bufferSpecs[Number(bufferSelect.value)];
  preview.setBuffer(spec);
  sliceControl.max = String(spec.dimensions[2] - 1);
  setSlice(0);
  if (!running) void perform(updatePreview);
}

async function updatePreview() {
  if (!preview) return;
  let index;
  do {
    index = Number(bufferSelect.value);
    const data = await simulation.readBuffer(index);
    if (index === Number(bufferSelect.value)) preview.setData(data);
  } while (index !== Number(bufferSelect.value));
}

async function step() {
  await simulation.step(input);
  await updatePreview();
}

async function reset() {
  await simulation.reset();
  await updatePreview();
}

async function downloadBuffer() {
  const index = Number(bufferSelect.value);
  const data = await simulation.readBuffer(index);
  const url = URL.createObjectURL(new Blob([data], { type: 'application/octet-stream' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = project.bufferSpecs[index].file;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  if (index !== Number(bufferSelect.value)) await updatePreview();
}

async function initialize() {
  project = await (await fetchAsset('project.json')).json();
  const language = project.language === 'fr' ? 'fr' : 'en';
  messages = translations[language];
  document.documentElement.lang = language;
  document.title = project.name;
  element('project-name').textContent = project.name;
  for (const id of ['step', 'reset', 'download']) element(id).textContent = messages[id];
  for (const id of ['steps', 'buffer', 'mode']) element(id + '-label').textContent = messages[id];
  element('canvas').setAttribute('aria-label', messages.preview);
  showStatus(messages.loading);

  simulation = await Simulation.create(project, { ...messages, onError: reportError });
  project.bufferSpecs.forEach((spec, i) => {
    const option = document.createElement('option');
    option.value = String(i);
    option.textContent = spec.name;
    bufferSelect.append(option);
  });
  if (project.bufferSpecs.length) {
    bufferSelect.value = String(project.initialBuffer);
    element('buffers').hidden = false;
    if (project.view2D || project.view3D) {
      const { Preview } = await import('./views.js');
      element('preview').hidden = false;
      element('view-label').hidden = !(project.view2D && project.view3D);
      modeSelect.value = project.view2D ? '2d' : '3d';
      preview = new Preview(element('canvas'), input);
      updateMode();
      selectBuffer();
    }
  }
  refreshControls();
}

runButton.addEventListener('click', toggleRun);
stepButton.addEventListener('click', () => perform(step));
resetButton.addEventListener('click', () => perform(reset));
downloadButton.addEventListener('click', () => perform(downloadBuffer));
bufferSelect.addEventListener('change', selectBuffer);
modeSelect.addEventListener('change', updateMode);
sliceControl.addEventListener('input', () => setSlice(Number(sliceControl.value)));
window.addEventListener('keydown', (event) => {
  if (event.target.matches?.('button, input, select') || !simulation) return;
  input.key = event.keyCode;
  if (event.code === 'Space') {
    event.preventDefault();
    if (!event.repeat) toggleRun();
  } else if (event.code === 'Enter' && !running && !event.repeat) {
    void perform(step);
  } else if (preview && modeSelect.value === '2d' && ['PageUp', 'PageDown'].includes(event.code)) {
    event.preventDefault();
    setSlice(Number(sliceControl.value) + (event.code === 'PageUp' ? 1 : -1));
  }
});
window.addEventListener('keyup', (event) => { if (input.key === event.keyCode) input.key = 0; });
window.addEventListener('blur', () => { input.button = 0; input.key = 0; });

initialize().catch(reportError);
