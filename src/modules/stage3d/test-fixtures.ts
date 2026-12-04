// Escenas reales usadas por varias pruebas (no es una prueba: se importa).

export const OFFICE_END = 'Cuando veas un bus o auto en movimiento, piensa en el viaje del petróleo desde la roca. ' +
  '¿Qué harías tú para que sea más seguro? La próxima vez que llenes el tanque, recuerda todo lo que hay detrás.';
export const OFFICE_END_SPEC = {
  stage: 'office', pattern: 'situation',
  pieces: [
    { id: 'conductor', kind: 'actor', spot: 'door' },
    { id: 'viaje', kind: 'card', spot: 'whiteboard_left', text: 'Del subsuelo al tanque de tu auto' },
    { id: 'pregunta', kind: 'card', spot: 'whiteboard_right', text: '¿Cómo lo hacemos más seguro?' },
  ],
  beats: [
    { cue: 'un bus o auto en movimiento', actions: [{ do: 'show', target: 'viaje' }, { do: 'gesture', anim: 'talk', actor: 'conductor' }] },
    { cue: 'el viaje del petróleo', actions: [{ do: 'walk', to: 'center', actor: 'conductor' }, { do: 'highlight', target: 'viaje' }] },
    { cue: '¿Qué harías tú', actions: [{ do: 'show', target: 'pregunta' }, { do: 'point', actor: 'conductor', target: 'pregunta' }] },
    { cue: 'La próxima vez que llenes', actions: [{ do: 'shot', name: 'close' }, { do: 'gesture', anim: 'think', actor: 'conductor' }] },
  ],
};
