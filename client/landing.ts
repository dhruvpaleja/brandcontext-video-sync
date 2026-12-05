import { drawNetwork } from './ui';

drawNetwork(document.getElementById('net') as unknown as SVGSVGElement);

document.getElementById('open-all')!.addEventListener('click', () => {
  window.open('/controller', 'controller');
  window.open('/display/screen-1', 'display-1', 'width=760,height=720,left=40,top=60');
  window.open('/display/screen-2', 'display-2', 'width=760,height=720,left=820,top=60');
});
