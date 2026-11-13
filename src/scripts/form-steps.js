// Formulario por pasos (diálogo de contacto y /cotizar): un campo a la vez,
// botón de flecha para avanzar y cinco bolitas que se llenan con el avance.
// Sin JS no corre y se ve el formulario completo, con la validación nativa.

const ARROW = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"></path></svg>';

const stepButton = (modifier, label) => {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `steps__btn steps__btn--${modifier}`;
  button.setAttribute('aria-label', label);
  button.innerHTML = ARROW;
  return button;
};

export function enhanceSteps(form, { checkBlank, syncInvalid }) {
  const fieldset = form.querySelector('.contact-form__fields');
  const send = form.querySelector('.send');
  const steps = [...fieldset.children].filter((child) => child.classList.contains('field'));
  const last = steps.length - 1;
  let current = 0;

  const controlsOf = (field) => [...field.querySelectorAll('input, select, textarea')];
  // El plan es un <select> oculto: lo que recibe el foco es su botón.
  const focusTarget = () => steps[current].querySelector('.field__input:not([hidden])');

  const progress = document.createElement('div');
  progress.className = 'steps__progress';
  progress.setAttribute('role', 'progressbar');
  progress.setAttribute('aria-valuemin', '1');
  progress.setAttribute('aria-valuemax', String(steps.length));
  const dots = steps.map(() => {
    const dot = document.createElement('span');
    dot.className = 'steps__dot';
    progress.append(dot);
    return dot;
  });
  fieldset.before(progress);

  const back = stepButton('back', 'Paso anterior');
  const next = stepButton('next', 'Siguiente paso');
  send.before(back);
  send.after(next);

  const go = (index, { focus = true } = {}) => {
    current = index;
    form.dataset.step = String(index);
    form.toggleAttribute('data-step-last', index === last);
    steps.forEach((field, i) => field.classList.toggle('is-current', i === index));
    dots.forEach((dot, i) => dot.classList.toggle('is-done', i <= index));
    progress.setAttribute('aria-valuenow', String(index + 1));
    progress.setAttribute('aria-valuetext', `Paso ${index + 1} de ${steps.length}`);
    if (focus) focusTarget()?.focus();
  };

  // Solo el campo a la vista: el error de los demás se ve al llegar a ellos.
  const validate = () => {
    const field = steps[current];
    const controls = controlsOf(field);
    controls.forEach(checkBlank);
    const valid = controls.every((control) => control.checkValidity());
    field.classList.toggle('is-checked', !valid);
    controls.forEach(syncInvalid);
    return valid;
  };

  const advance = () => {
    if (validate() && current < last) go(current + 1);
  };

  next.addEventListener('click', advance);
  back.addEventListener('click', () => go(current - 1));

  // Enter en un campo de una línea avanza. Dentro del mensaje es salto de
  // línea, y en la casilla o en el plan conserva su comportamiento.
  form.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || current === last) return;
    if (!event.target.matches('input:not([type="checkbox"])')) return;
    event.preventDefault();
    advance();
  });

  form.addEventListener('reset', () => {
    steps.forEach((field) => field.classList.remove('is-checked'));
    go(0, { focus: false });
  });

  // El diálogo conserva el paso al cerrarse: al volver, el foco va al campo
  // a la vista (autofocus solo sirve para el primero).
  form.closest('dialog')?.addEventListener('toggle', (event) => {
    if (event.newState === 'open') focusTarget()?.focus();
  });

  go(0, { focus: false });

  // Un intento de envío con errores lleva al primer paso que los tiene.
  const showInvalid = () => {
    const index = steps.findIndex((field) => controlsOf(field).some((c) => !c.validity.valid));
    if (index >= 0) go(index, { focus: false });
  };

  return { showInvalid };
}
