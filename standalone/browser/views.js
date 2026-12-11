function fraction(value) {
  return Number.isFinite(value) ? value - Math.floor(value) : 0;
}

function hueChannel(hue, offset) {
  const k = (offset + hue) % 6;
  return Math.round(255 * (1 - Math.max(0, Math.min(k, 4 - k, 1))));
}

function writeColor(values, type, cell, pixels, offset, volume) {
  if (type === 'vec3f' || type === 'vec4f') {
    const lane = 4 * cell;
    for (let i = 0; i < 3; i += 1) pixels[offset + i] = Math.round(fraction(values[lane + i]) * 255);
    pixels[offset + 3] = type === 'vec4f' ? Math.round(fraction(values[lane + 3]) * 255)
      : volume ? Math.max(pixels[offset], pixels[offset + 1], pixels[offset + 2]) : 255;
  } else if (type === 'float') {
    const hue = 5 * fraction(values[cell]);
    pixels[offset] = hueChannel(hue, 5);
    pixels[offset + 1] = hueChannel(hue, 3);
    pixels[offset + 2] = hueChannel(hue, 1);
    pixels[offset + 3] = 255;
  } else {
    const packed = values[cell];
    for (let i = 0; i < 4; i += 1) pixels[offset + i] = (packed >>> (i * 8)) & 255;
  }
}

export class Preview {
  constructor(canvas, input) {
    this.canvas = canvas;
    this.context = canvas.getContext('2d');
    this.sliceCanvas = document.createElement('canvas');
    this.sliceContext = this.sliceCanvas.getContext('2d');
    this.input = input;
    this.angle = 0.8;
    this.elevation = 0.55;
    this.zoom = 1;
    this.mode = '2d';
    this.slice = 0;
    this.drag = null;
    this.dimensions = [1, 1, 1];
    this.watchPointer();
    new ResizeObserver(() => this.draw()).observe(canvas);
  }

  setBuffer(spec) {
    this.data = null;
    this.type = spec.type;
    this.dimensions = spec.dimensions;
    this.setSlice(0);
    this.draw();
  }

  setData(data) {
    this.data = this.type === 'int' || this.type === 'uint' ? new Uint32Array(data) : new Float32Array(data);
    this.draw();
  }

  setMode(mode) {
    this.mode = mode;
    this.input.x = 0;
    this.input.y = 0;
    this.input.z = mode === '2d' ? this.slice : 0;
    this.draw();
  }

  setSlice(slice) {
    this.slice = slice;
    if (this.mode === '2d') this.input.z = slice;
    this.draw();
  }

  watchPointer() {
    const canvas = this.canvas;
    canvas.addEventListener('pointerdown', (event) => {
      canvas.focus();
      canvas.setPointerCapture(event.pointerId);
      this.drag = [event.clientX, event.clientY];
      this.updateInput(event);
    });
    canvas.addEventListener('pointermove', (event) => {
      if (this.mode === '3d' && this.drag && (event.buttons & 2)) {
        this.angle += (event.clientX - this.drag[0]) * 0.012;
        this.elevation = Math.max(-1.5, Math.min(1.5, this.elevation + (event.clientY - this.drag[1]) * 0.012));
        this.draw();
      }
      if (this.drag) this.drag = [event.clientX, event.clientY];
      this.updateInput(event);
    });
    canvas.addEventListener('pointerup', (event) => {
      this.drag = null;
      this.updateInput(event);
    });
    const clear = () => {
      this.drag = null;
      this.input.button = 0;
    };
    canvas.addEventListener('pointercancel', clear);
    canvas.addEventListener('lostpointercapture', clear);
    canvas.addEventListener('pointerleave', () => {
      this.input.x = 0;
      this.input.y = 0;
      this.input.z = this.mode === '2d' ? this.slice : 0;
    });
    canvas.addEventListener('contextmenu', (event) => event.preventDefault());
    canvas.addEventListener('wheel', (event) => {
      if (this.mode !== '3d') return;
      event.preventDefault();
      this.zoom = Math.max(0.5, Math.min(4, this.zoom * Math.exp(-event.deltaY * 0.001)));
      this.draw();
      this.updateInput(event);
    }, { passive: false });
  }

  updateInput(event) {
    const rect = this.canvas.getBoundingClientRect();
    const screenX = (event.clientX - rect.left) * this.canvas.width / rect.width;
    const screenY = (event.clientY - rect.top) * this.canvas.height / rect.height;
    const position = this.mode === '2d' ? this.slicePosition(screenX, screenY) : this.volumePosition(screenX, screenY);
    [this.input.x, this.input.y, this.input.z] = position;
    this.input.button = event.buttons & 1 ? 1 : event.buttons & 4 ? 2 : event.buttons & 2 ? 3 : 0;
  }

  draw() {
    const { canvas, context } = this;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const scale = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.round(rect.width * scale);
    const height = Math.round(rect.height * scale);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    context.clearRect(0, 0, width, height);
    if (!this.data) return;
    if (this.mode === '2d') this.drawSlice();
    else this.drawVolume();
  }

  sliceArea() {
    const [width, height] = this.dimensions;
    const scale = Math.min(this.canvas.width / width, this.canvas.height / height);
    const w = width * scale;
    const h = height * scale;
    return { x: (this.canvas.width - w) / 2, y: (this.canvas.height - h) / 2, w, h };
  }

  slicePosition(x, y) {
    const area = this.sliceArea();
    const u = (x - area.x) / area.w;
    const v = (y - area.y) / area.h;
    if (u < 0 || u >= 1 || v < 0 || v >= 1) return [0, 0, this.slice];
    const [width, height] = this.dimensions;
    return [Math.floor(u * width), height - 1 - Math.floor(v * height), this.slice];
  }

  drawSlice() {
    const [width, height] = this.dimensions;
    const scale = Math.min(1, 1024 / Math.max(width, height));
    const cols = Math.max(1, Math.round(width * scale));
    const rows = Math.max(1, Math.round(height * scale));
    if (this.sliceCanvas.width !== cols || this.sliceCanvas.height !== rows) {
      this.sliceCanvas.width = cols;
      this.sliceCanvas.height = rows;
    }
    const image = this.sliceContext.createImageData(cols, rows);
    const layer = this.slice * width * height;
    for (let y = 0; y < rows; y += 1) {
      const row = layer + (height - 1 - Math.floor(y * height / rows)) * width;
      for (let x = 0; x < cols; x += 1) {
        const cell = row + Math.floor(x * width / cols);
        writeColor(this.data, this.type, cell, image.data, (y * cols + x) * 4, false);
      }
    }
    this.sliceContext.putImageData(image, 0, 0);
    const { x, y, w, h } = this.sliceArea();
    this.context.imageSmoothingEnabled = false;
    this.context.drawImage(this.sliceCanvas, x, y, w, h);
  }

  camera() {
    const cos = Math.cos(this.angle);
    const sin = Math.sin(this.angle);
    const rise = Math.sin(this.elevation);
    const level = Math.cos(this.elevation);
    const scale = 0.31 * Math.min(this.canvas.width, this.canvas.height) * this.zoom;
    const extent = Math.max(...this.dimensions);
    return {
      right: [cos, -sin, 0],
      up: [-rise * sin, -rise * cos, level],
      forward: [level * sin, level * cos, rise],
      bounds: this.dimensions.map((length) => length / extent),
      scale,
      cx: this.canvas.width / 2,
      cy: this.canvas.height / 2,
    };
  }

  volumePosition(x, y) {
    const { right, up, forward, bounds, scale, cx, cy } = this.camera();
    const u = (x - cx) / scale;
    const v = (cy - y) / scale;
    const base = right.map((component, axis) => component * u + up[axis] * v);
    let near = -Infinity;
    let far = Infinity;
    for (let axis = 0; axis < 3; axis += 1) {
      const speed = forward[axis];
      if (Math.abs(speed) < 1e-8) {
        if (Math.abs(base[axis]) > bounds[axis]) return [0, 0, 0];
        continue;
      }
      const a = (-bounds[axis] - base[axis]) / speed;
      const b = (bounds[axis] - base[axis]) / speed;
      near = Math.max(near, Math.min(a, b));
      far = Math.min(far, Math.max(a, b));
      if (near > far) return [0, 0, 0];
    }
    return base.map((value, axis) => {
      const normalized = 0.5 * (1 + (value + forward[axis] * far) / bounds[axis]);
      return Math.max(0, Math.min(this.dimensions[axis] - 1, Math.floor(normalized * this.dimensions[axis])));
    });
  }

  drawVolume() {
    const { context, dimensions, data, type } = this;
    const { right, up, forward, bounds, scale, cx, cy } = this.camera();
    const [width, height, depth] = dimensions;
    const [nx, ny, nz] = dimensions.map((count) => Math.min(count, 20));
    const rgba = new Uint8Array(4);
    const dots = [];
    for (let z = 0; z < nz; z += 1) {
      const wz = ((z + 0.5) * 2 / nz - 1) * bounds[2];
      const layer = Math.floor(z * depth / nz) * width * height;
      for (let y = 0; y < ny; y += 1) {
        const wy = ((y + 0.5) * 2 / ny - 1) * bounds[1];
        const row = layer + Math.floor(y * height / ny) * width;
        for (let x = 0; x < nx; x += 1) {
          writeColor(data, type, row + Math.floor(x * width / nx), rgba, 0, true);
          if (!rgba[3]) continue;
          const wx = ((x + 0.5) * 2 / nx - 1) * bounds[0];
          dots.push({
            x: cx + (right[0] * wx + right[1] * wy) * scale,
            y: cy - (up[0] * wx + up[1] * wy + up[2] * wz) * scale,
            depth: forward[0] * wx + forward[1] * wy + forward[2] * wz,
            color: `rgb(${rgba[0]} ${rgba[1]} ${rgba[2]} / ${rgba[3] / 255})`,
          });
        }
      }
    }
    dots.sort((a, b) => a.depth - b.depth);
    const size = Math.max(2, 1.7 * scale / Math.max(nx, ny, nz));
    for (const dot of dots) {
      context.fillStyle = dot.color;
      context.fillRect(dot.x - size / 2, dot.y - size / 2, size, size);
    }
  }
}
