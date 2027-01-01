/* Fundo de seda em movimento (WebGL). Desenha pregas de tecido com luz e brilho; renderiza a baixa resolução (poupa bateria). */
(() => {
  const host = document.querySelector('.silk');
  if (!host) return;
  const cv = document.createElement('canvas');
  host.prepend(cv);
  const gl = cv.getContext('webgl', { antialias: false, alpha: false, powerPreference: 'low-power' });
  if (!gl) { cv.remove(); return; } // sem WebGL fica o degradé CSS

  const vs = 'attribute vec2 a;void main(){gl_Position=vec4(a,0.,1.);}';
  const fs = `precision highp float;
uniform vec2 r;uniform float t;uniform vec3 c0;uniform vec3 c1;uniform vec3 c2;uniform float k;
vec2 warp(vec2 p,float t){
  p+=0.30*vec2(sin(p.y*1.3+t*0.5),cos(p.x*1.1-t*0.42));
  p+=0.08*vec2(sin(p.y*3.1-t*0.7+1.7),cos(p.x*2.7+t*0.6));
  return p;
}
float height(vec2 p,float t){
  p=warp(p,t);
  float h=sin(p.x*2.1+p.y*1.1+t*0.4)*0.6;
  h+=sin(p.x*3.6-p.y*2.2-t*0.5)*0.26;
  h+=sin(p.x*7.0+p.y*4.4+t*0.7)*0.035;
  return h;
}
void main(){
  vec2 p=gl_FragCoord.xy/r.y*3.0;
  float e=0.012,h=height(p,t);
  vec3 n=normalize(vec3((h-height(p+vec2(e,0.),t))/e*0.30,(h-height(p+vec2(0.,e),t))/e*0.30,1.0));
  vec3 l=normalize(vec3(-0.45,0.55,0.7));
  float diff=dot(n,l)*0.5+0.5;
  float spec=pow(max(dot(reflect(-l,n),vec3(0.,0.,1.)),0.),5.0);
  float ty=1.0-gl_FragCoord.y/r.y;
  vec3 base=mix(c0,c1,smoothstep(0.0,0.55,ty));
  base=mix(base,c2,smoothstep(0.45,1.0,ty));
  vec3 col=base*(0.7+0.55*diff*k)+spec*0.17*k*vec3(0.72,0.84,1.0);
  // trama do tecido (malha fina em diagonal, deformada pelas pregas)
  vec2 q=mat2(0.94,-0.34,0.34,0.94)*(warp(p,t)*46.0);
  float weave=sin(q.x*3.1416)*sin(q.y*3.1416);
  col*=1.0+weave*0.08*(1.0-smoothstep(0.6,1.0,ty));
  col=mix(col,c2,smoothstep(0.62,1.0,ty)*0.7);
  gl_FragColor=vec4(col,1.0);
}`;
  const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return gl.getShaderParameter(s, gl.COMPILE_STATUS) ? s : null; };
  const v = sh(gl.VERTEX_SHADER, vs), f = sh(gl.FRAGMENT_SHADER, fs);
  if (!v || !f) { cv.remove(); return; }
  const pr = gl.createProgram(); gl.attachShader(pr, v); gl.attachShader(pr, f); gl.linkProgram(pr);
  if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) { cv.remove(); return; }
  gl.useProgram(pr);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(pr, 'a'); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  const U = n => gl.getUniformLocation(pr, n);
  const u = { r: U('r'), t: U('t'), c0: U('c0'), c1: U('c1'), c2: U('c2'), k: U('k') };

  const mq = matchMedia('(prefers-color-scheme: dark)'), still = matchMedia('(prefers-reduced-motion: reduce)');
  const pal = d => d
    ? { c0: [0.012, 0.02, 0.045], c1: [0.06, 0.11, 0.2], c2: [0.03, 0.06, 0.12], k: 0.75 }
    : { c0: [0.04, 0.055, 0.10], c1: [0.42, 0.50, 0.63], c2: [0.79, 0.81, 0.84], k: 1 };
  function size() {
    const w = Math.max(2, Math.round(host.clientWidth * 0.75)), h = Math.max(2, Math.round(host.clientHeight * 0.75));
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; gl.viewport(0, 0, w, h); }
  }
  function draw(ms) {
    size();
    const P = pal(mq.matches);
    gl.uniform2f(u.r, cv.width, cv.height); gl.uniform1f(u.t, ms * 0.001 * 0.8);
    gl.uniform3fv(u.c0, P.c0); gl.uniform3fv(u.c1, P.c1); gl.uniform3fv(u.c2, P.c2); gl.uniform1f(u.k, P.k);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
  let last = 0;
  function loop(ms) {
    requestAnimationFrame(loop);
    if (document.hidden || ms - last < 33) return; // ~30 fps
    last = ms; draw(ms);
  }
  draw(4000);
  if (!still.matches) requestAnimationFrame(loop);
  addEventListener('resize', () => draw(performance.now()));
  mq.addEventListener?.('change', () => draw(performance.now()));
})();
