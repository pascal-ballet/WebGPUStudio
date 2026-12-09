(function (global) {
  'use strict';

  const identifier = /^[A-Za-z_]\w*$/;
  const literal = /^(?:0[xX][\da-fA-F]+(?:\.[\da-fA-F]*)?[pP][+-]?\d+[fh]?|0[xX][\da-fA-F]+[iu]?|(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?[fiuh]?)/;
  const precedence = new Map([
    ['||', 1], ['&&', 2], ['|', 3], ['^', 4], ['&', 5],
    ['==', 6], ['!=', 6], ['<', 7], ['>', 7], ['<=', 7], ['>=', 7],
    ['<<', 8], ['>>', 8], ['+', 9], ['-', 9], ['*', 10], ['/', 10], ['%', 10],
  ]);
  const assignments = new Set(['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=']);

  function tokenize(source) {
    const tokens = [];
    let line = 1;
    let offset = 0;
    while (offset < source.length) {
      const first = source[offset];
      if (/\s/.test(first)) {
        if (first === '\n') line += 1;
        offset += 1;
        continue;
      }
      const pair = source.slice(offset, offset + 2);
      if (pair === '//') {
        offset = source.indexOf('\n', offset + 2);
        if (offset === -1) break;
        continue;
      }
      if (pair === '/*') {
        let depth = 1;
        offset += 2;
        while (offset < source.length && depth) {
          const comment = source.slice(offset, offset + 2);
          if (comment === '/*' || comment === '*/') {
            depth += comment === '/*' ? 1 : -1;
            offset += 2;
          } else {
            if (source[offset] === '\n') line += 1;
            offset += 1;
          }
        }
        if (depth) throw new Error('WGSL L' + line + ': unterminated comment');
        continue;
      }
      const rest = source.slice(offset);
      const token = rest.match(literal)?.[0] ?? rest.match(/^(?:[A-Za-z_]\w*|<<=|>>=|->|<<|>>|==|!=|<=|>=|&&|\|\||\+\+|--|[+\-*/%&|^]=|[{}()[\].,:;@~!+*/%&|^=<>\-])/)?.[0];
      if (!token) throw new Error('WGSL L' + line + ': unsupported character ' + first);
      tokens.push({ value: token, line });
      offset += token.length;
    }
    return [...tokens, { value: '<end>', line }];
  }

  class Parser {
    constructor(source) { this.tokens = tokenize(source); this.index = 0; }

    get current() { return this.tokens[this.index]; }

    peek(value) { return this.current.value === value; }

    take() {
      if (this.peek('<end>')) this.fail('unexpected end of shader');
      return this.tokens[this.index++];
    }

    eat(value) {
      if (!this.peek(value)) return false;
      this.take();
      return true;
    }

    expect(value) {
      if (!this.eat(value)) this.fail('expected "' + value + '", found "' + this.current.value + '"');
    }

    fail(message, token = this.current) {
      throw new Error('WGSL L' + token.line + ': ' + message);
    }

    name() {
      if (!identifier.test(this.current.value)) this.fail('expected an identifier');
      return this.take().value;
    }

    closeType() {
      if (this.peek('>>') || this.peek('>=') || this.peek('>>=')) this.current.value = this.current.value.slice(1);
      else this.expect('>');
    }

    type() {
      const token = this.current;
      const name = this.name();
      if (!this.eat('<')) return { name, token };
      if (name === 'ptr') {
        const address = this.name();
        this.expect(',');
        const element = this.type();
        const access = this.eat(',') ? this.name() : '';
        this.closeType();
        return { name, address, element, access, token };
      }
      const element = this.type();
      const count = this.eat(',') ? this.expression(9) : null;
      this.closeType();
      return { name, element, count, token };
    }

    attributes() {
      const attributes = new Map();
      while (this.eat('@')) {
        const name = this.name();
        attributes.set(name, this.eat('(') ? this.list(')', () => this.expression()) : []);
      }
      return attributes;
    }

    list(end, parse) {
      const items = [];
      while (!this.eat(end)) {
        items.push(parse());
        if (!this.eat(',')) {
          this.expect(end);
          break;
        }
      }
      return items;
    }

    expression(min = 1) {
      const token = this.take();
      let left;
      if (['!', '~', '-', '*', '&'].includes(token.value)) {
        left = { kind: 'unary', token, value: this.expression(11) };
      } else if (token.value === '(') {
        left = this.expression();
        this.expect(')');
      } else if (literal.test(token.value)) {
        left = { kind: 'number', token };
      } else if (identifier.test(token.value)) {
        let template;
        if (this.peek('<') && /^(?:vec[234]|array|bitcast|mat[234]x[234])$/.test(token.value)) {
          this.expect('<');
          const element = this.type();
          const count = this.eat(',') ? this.expression(9) : null;
          this.closeType();
          template = { name: token.value, element, count, token };
        }
        left = { kind: 'name', token, template };
      } else {
        this.fail('unexpected expression token "' + token.value + '"', token);
      }

      while (true) {
        if (this.eat('(')) left = { kind: 'call', token, callee: left, args: this.list(')', () => this.expression()) };
        else if (this.eat('[')) {
          left = { kind: 'index', token, base: left, index: this.expression() };
          this.expect(']');
        } else if (this.eat('.')) left = { kind: 'member', token, base: left, member: this.name() };
        else break;
      }
      while ((precedence.get(this.current.value) || 0) >= min) {
        const op = this.take();
        left = { kind: 'binary', token: op, left, right: this.expression(precedence.get(op.value) + 1) };
      }
      return left;
    }

    declaration(token) {
      const name = this.name();
      const type = this.eat(':') ? this.type() : null;
      return { kind: 'declare', token, name, type, value: this.eat('=') ? this.expression() : null };
    }

    update() {
      const token = this.current;
      if (this.eat('var') || this.eat('let') || this.eat('const')) return this.declaration(token);
      const target = this.expression();
      if (assignments.has(this.current.value)) {
        const op = this.take().value;
        return { kind: 'assign', token, target, op, value: this.expression() };
      }
      if (this.peek('++') || this.peek('--')) return { kind: 'assign', token, target, op: this.take().value };
      return { kind: 'expression', token, value: target };
    }

    block() {
      this.expect('{');
      const body = [];
      while (!this.eat('}')) body.push(this.statement());
      return body;
    }

    statement() {
      const token = this.current;
      if (this.peek('{')) return { kind: 'block', token, body: this.block() };
      if (this.eat(';')) return { kind: 'empty', token };
      if (this.eat('if')) {
        const condition = this.expression();
        const body = this.block();
        const otherwise = this.eat('else') ? (this.peek('if') ? [this.statement()] : this.block()) : null;
        return { kind: 'if', token, condition, body, otherwise };
      }
      if (this.eat('for')) {
        this.expect('(');
        const init = this.peek(';') ? null : this.update();
        this.expect(';');
        const condition = this.peek(';') ? null : this.expression();
        this.expect(';');
        const next = this.peek(')') ? null : this.update();
        this.expect(')');
        return { kind: 'for', token, init, condition, next, body: this.block() };
      }
      if (this.eat('while')) return { kind: 'while', token, condition: this.expression(), body: this.block() };
      if (this.eat('loop')) return { kind: 'while', token, condition: null, body: this.block() };
      if (this.eat('switch')) {
        const value = this.expression();
        this.expect('{');
        const cases = [];
        while (!this.eat('}')) {
          this.eat('case');
          const labels = [];
          do {
            labels.push(this.eat('default') ? null : this.expression());
          } while (this.eat(',') && !this.peek(':') && !this.peek('{'));
          this.eat(':');
          cases.push({ labels, body: this.block() });
        }
        return { kind: 'switch', token, value, cases };
      }
      if (['return', 'break', 'continue'].includes(token.value)) {
        this.take();
        const value = token.value === 'return' && !this.peek(';') ? this.expression() : null;
        this.expect(';');
        return { kind: token.value, token, value };
      }
      if (['continuing', 'discard', '@'].includes(token.value)) this.fail('unsupported statement "' + token.value + '"');
      const result = this.update();
      this.expect(';');
      return result;
    }

    module() {
      const declarations = [];
      while (!this.peek('<end>')) {
        if (this.eat(';')) continue;
        const attrs = this.attributes();
        const token = this.take();
        if (token.value === 'fn') {
          const name = this.name();
          this.expect('(');
          const params = this.list(')', () => {
            const attrs = this.attributes();
            const name = this.name();
            this.expect(':');
            return { name, attrs, type: this.type() };
          });
          let type = null;
          if (this.eat('->')) {
            if (this.attributes().size) this.fail('return attributes are not supported');
            type = this.type();
          }
          declarations.push({ kind: 'fn', token, name, attrs, params, type, body: this.block() });
        } else if (token.value === 'struct') {
          const name = this.name();
          this.expect('{');
          const fields = this.list('}', () => {
            if (this.attributes().size) this.fail('explicit structure layouts are not supported');
            const name = this.name();
            this.expect(':');
            return { name, type: this.type() };
          });
          declarations.push({ kind: 'struct', token, name, fields, attrs });
        } else if (token.value === 'alias') {
          const name = this.name();
          this.expect('=');
          declarations.push({ kind: 'alias', token, name, type: this.type(), attrs });
          this.expect(';');
        } else if (token.value === 'const') {
          declarations.push({ ...this.declaration(token), attrs });
          this.expect(';');
        } else if (token.value === 'var') {
          this.expect('<');
          const address = this.name();
          const access = this.eat(',') ? this.name() : '';
          this.closeType();
          declarations.push({ ...this.declaration(token), kind: 'global', attrs, address, access });
          this.expect(';');
        } else {
          this.fail('unsupported module declaration "' + token.value + '"', token);
        }
      }
      return declarations;
    }
  }

  const scalarNames = { i32: 'int', u32: 'uint', f32: 'float', bool: 'bool', ai: 'int', af: 'float' };
  const expression = (code, type, address = 'function') => ({ code, type, address });
  const numeric = (base, lanes = 1) => ({ base, lanes });
  const unsigned = numeric('u32');
  const flag = numeric('bool');
  const voidType = { cname: 'void' };
  const userName = (name) => 'w_' + name;
  const abstract = (type) => type.base === 'ai' || type.base === 'af';
  const concrete = (type) => abstract(type) ? numeric(type.base === 'ai' ? 'i32' : 'f32', type.lanes) : type;
  const itemName = (type) => {
    if (type.pointer) {
      const prefix = { storage: '__global ', workgroup: '__local ', function: '__private ', private: '__private ' }[type.pointer];
      return prefix + (type.readOnly ? 'const ' : '') + itemName(type.element.count === null ? type.element.element : type.element) + '*';
    }
    if (!type.base) return type.cname;
    if (type.lanes === 1) return scalarNames[type.base];
    return (type.base === 'bool' ? 'int' : scalarNames[type.base]) + type.lanes;
  };
  const zero = (type) => '(' + itemName(type) + ')' + (type.fields || type.count ? '{0}' : '(0)');
  const same = (left, right) => left.base && right.base
    ? left.base === right.base && left.lanes === right.lanes
    : itemName(left) === itemName(right);

  function cast(value, type) {
    if (same(value.type, type) || type.pointer || !type.base) return value.code;
    const ctype = itemName(type);
    if (concrete(value.type).base === 'f32' && ['i32', 'u32'].includes(type.base)) {
      const converted = 'convert_' + itemName(numeric(type.base, value.type.lanes)) + '_sat_rtz(' + value.code + ')';
      return type.lanes === value.type.lanes ? converted : '(' + ctype + ')(' + converted + ')';
    }
    if (type.lanes > 1 && value.type.lanes > 1) return 'convert_' + ctype + '(' + value.code + ')';
    return '(' + ctype + ')(' + value.code + ')';
  }

  function common(left, right) {
    const lanes = Math.max(left.lanes, right.lanes);
    if (left.base === right.base) return numeric(left.base, lanes);
    if (!abstract(left)) return numeric(left.base, lanes);
    if (!abstract(right)) return numeric(right.base, lanes);
    return numeric(left.base === 'af' || right.base === 'af' ? 'af' : 'ai', lanes);
  }

  const singleMath = new Set(('sin cos tan asin acos atan sinh cosh tanh asinh acosh atanh ceil floor trunc ' +
    'round sqrt exp exp2 log log2 sign abs inverseSqrt fract radians degrees saturate normalize ' +
    'countOneBits countLeadingZeros reverseBits').split(' '));
  const combineMath = new Set(('atan2 pow min max clamp step smoothstep mix fma cross dot distance length reflect refract ' +
    'faceForward ldexp').split(' '));
  const builtinVectors = {
    global_invocation_id: 'get_global_id',
    local_invocation_id: 'get_local_id',
    workgroup_id: 'get_group_id',
    num_workgroups: 'get_num_groups',
  };

  class OpenClEmitter {
    constructor(module, entry, bindings, parser) {
      this.parser = parser;
      this.prelude = [];
      this.arrays = new Map();
      this.defining = new Set();
      this.constants = new Map();
      this.globals = new Map();
      this.types = new Map();
      this.functions = new Map();
      this.used = new Set();
      this.resources = [];
      this.privateVariables = [];
      this.tempId = 0;
      this.fractTypes = new Map();

      for (const decl of module) {
        const table = { declare: this.constants, struct: this.types, alias: this.types, fn: this.functions }[decl.kind];
        if (table) table.set(decl.name, decl);
      }
      for (const decl of module) {
        if (decl.kind !== 'global') continue;
        if (decl.address === 'private') this.addPrivate(decl);
        else this.addResource(decl, bindings);
      }
      this.resources.sort((first, second) => first.order - second.order);
      if (this.resources.length !== bindings.size) throw new Error('WGSL resources do not match the Studio buffer layout.');
      this.entry = this.functions.get(entry);
      if (!this.entry?.attrs.has('compute')) throw new Error('WGSL compute entry "' + entry + '" was not found.');
    }

    fail(message, node) { this.parser.fail(message, node.token); }

    resolveType(node, env = new Map()) {
      if (!node) return voidType;
      if (Object.hasOwn(scalarNames, node.name) && !abstract(numeric(node.name))) return numeric(node.name);
      const vector = /^vec([234])([fiub])?$/.exec(node.name);
      if (vector) {
        const base = node.element ? this.resolveType(node.element, env).base : { f: 'f32', i: 'i32', u: 'u32', b: 'bool' }[vector[2]];
        if (base) return numeric(base, Number(vector[1]));
      }
      if (node.name === 'ptr') {
        if (!['storage', 'function', 'private', 'workgroup'].includes(node.address)) this.fail('unsupported pointer address space ' + node.address, node);
        return { pointer: node.address, element: this.resolveType(node.element, env), readOnly: node.access === 'read' };
      }
      if (node.name === 'array') {
        const element = this.resolveType(node.element, env);
        if (!node.count) return { element, count: null };
        const count = this.expr(node.count, env).code;
        const key = itemName(element) + '[' + count + ']';
        if (!this.arrays.has(key)) {
          const cname = 'wg_array_' + this.arrays.size;
          this.arrays.set(key, { cname, element, count });
          this.prelude.push('typedef struct { ' + itemName(element) + ' items[' + count + ']; } ' + cname + ';');
        }
        return this.arrays.get(key);
      }
      const declaration = this.types.get(node.name);
      if (!declaration) this.fail('unsupported type "' + node.name + '"', node);
      if (declaration.resolved) return declaration.resolved;
      if (this.defining.has(declaration)) this.fail('recursive type "' + node.name + '"', node);
      this.defining.add(declaration);
      if (declaration.kind === 'alias') {
        declaration.resolved = this.resolveType(declaration.type, env);
      } else {
        const fields = new Map(declaration.fields.map((field) => [field.name, this.resolveType(field.type, env)]));
        const cname = 'wg_type_' + node.name;
        declaration.resolved = { cname, fields };
        this.prelude.push('typedef struct {\n' + Array.from(fields, ([name, type]) =>
          '    ' + itemName(type) + ' ' + userName(name) + ';').join('\n') + '\n} ' + cname + ';');
      }
      this.defining.delete(declaration);
      return declaration.resolved;
    }

    number(node) {
      const original = node.token.value;
      const hex = /^0x/i.test(original);
      const isFloat = hex ? /p/i.test(original) : /[.efh]/i.test(original);
      if (isFloat) {
        if (original.endsWith('h')) this.fail('f16 literals are not supported', node);
        const explicit = original.endsWith('f');
        let code = explicit ? original.slice(0, -1) : original;
        if (!hex && !/[.e]/i.test(code)) code += '.0';
        return expression(code + 'f', numeric(explicit ? 'f32' : 'af'));
      }
      if (original.endsWith('u')) return expression(original, unsigned);
      if (original.endsWith('i')) return expression(original.slice(0, -1), numeric('i32'));
      return expression(original, numeric('ai'));
    }

    lookup(name, env, node) {
      const value = env.get(name) ?? this.globals.get(name);
      if (value) return value;
      const constant = this.constants.get(name);
      if (!constant) this.fail('unresolved identifier "' + name + '"', node);
      if (this.defining.has(constant)) this.fail('recursive constant "' + name + '"', node);
      this.defining.add(constant);
      const initial = this.expr(constant.value, new Map());
      const type = constant.type ? this.resolveType(constant.type) : initial.type;
      const code = 'wg_const_' + name;
      const result = expression(code, type);
      this.prelude.push('#define ' + code + ' (' + cast(initial, type) + ')');
      this.globals.set(name, result);
      this.defining.delete(constant);
      return result;
    }

    addPrivate(node) {
      if (node.attrs.size) this.fail('unsupported private variable attributes', node);
      const initial = node.value && this.expr(node.value, new Map());
      if (!initial && !node.type) this.fail('private variable has no type or initial value', node);
      const type = node.type ? this.resolveType(node.type) : concrete(initial.type);
      if (!itemName(type)) this.fail('runtime-sized private array', node);
      const pointer = 'wg_private_' + node.name;
      const value = 'wg_private_value_' + node.name;
      const declare = itemName(type) + ' ' + value + ' = ' + (initial ? cast(initial, type) : zero(type));
      this.privateVariables.push({ pointer, type, value, declare });
      this.globals.set(node.name, expression('(*' + pointer + ')', type, 'private'));
    }

    helperArguments() {
      return [...this.resources.map((item) => item.code), ...this.privateVariables.map((item) => item.pointer)];
    }

    addResource(node, bindings) {
      const binding = Number(node.attrs.get('binding')?.[0]?.token.value);
      const group = Number(node.attrs.get('group')?.[0]?.token.value);
      const resource = bindings.get(binding);
      if (group !== 0 || !resource || !['uniform', 'storage'].includes(node.address) || node.value) {
        this.fail('unsupported buffer declaration "' + node.name + '"', node);
      }
      const type = this.resolveType(node.type);
      if ((resource.capacity === undefined && (node.address !== 'uniform' || type.base !== 'u32' || type.lanes !== 1)) ||
          (resource.capacity !== undefined && (node.address !== 'storage' || type.count !== null || !type.element.base))) {
        this.fail('unsupported type or address space for "' + node.name + '"', node);
      }
      const code = 'wg_binding_' + binding;
      const info = { ...expression(code, type, node.address), ...resource, readOnly: node.access === 'read' };
      if (this.resources.some((item) => item.order === info.order)) this.fail('duplicate binding ' + binding, node);
      this.globals.set(node.name, info);
      this.resources.push(info);
    }

    expr(node, env) {
      switch (node.kind) {
        case 'number': return this.number(node);
        case 'name': {
          const name = node.token.value;
          if (name === 'true' || name === 'false') return expression(name, flag);
          return this.lookup(name, env, node);
        }
        case 'unary': {
          const value = this.expr(node.value, env);
          const op = node.token.value;
          if (op === '&') {
            const type = { pointer: value.address, element: value.type, readOnly: value.readOnly };
            return expression(value.type.count === null ? value.code : '(&' + value.code + ')', type);
          }
          if (op === '*') {
            if (!value.type.pointer) this.fail('expected a pointer', node);
            const element = value.type.element;
            return expression(element.count === null ? value.code : '(*' + value.code + ')', element, value.type.pointer);
          }
          return expression('(' + op + value.code + ')', value.type);
        }
        case 'member': {
          const base = this.expr(node.base, env);
          if (base.type.fields?.has(node.member)) {
            return expression(base.code + '.' + userName(node.member), base.type.fields.get(node.member), base.address);
          }
          if (base.type.lanes > 1 && /^[xyzwrgba]{1,4}$/.test(node.member)) {
            const swizzle = node.member.replace(/[rgba]/g, (component) => 'xyzw'['rgba'.indexOf(component)]);
            return expression(base.code + '.' + swizzle, numeric(base.type.base, swizzle.length), base.address);
          }
          this.fail('unknown member "' + node.member + '"', node);
          break;
        }
        case 'index': {
          const base = this.expr(node.base, env);
          const element = base.type.element ?? (base.type.lanes > 1 ? numeric(base.type.base) : null);
          if (!element) this.fail('value is not indexable', node);
          const index = this.expr(node.index, env).code;
          const limit = base.capacity !== undefined ? String(base.capacity) :
            (base.type.count || (base.type.lanes > 1 ? String(base.type.lanes) : null));
          const subscript = env.get(node) ?? (limit ? 'min((uint)(' + index + '), (uint)(' + limit + ' - 1))' : index);
          return expression(base.code + (base.type.count ? '.items' : '') + '[' + subscript + ']', element, base.address);
        }
        case 'binary': return this.binary(node, env);
        case 'call': return this.call(node, env);
        default: this.fail('unsupported expression', node);
      }
    }

    binary(node, env) {
      const left = this.expr(node.left, env);
      const right = this.expr(node.right, env);
      const op = node.token.value;
      const type = common(left.type, right.type);
      const L = cast(left, type);
      const R = cast(right, type);
      if (op === '%' && concrete(type).base === 'f32') return expression('fmod(' + L + ', ' + R + ')', type);
      if (['==', '!=', '<', '>', '<=', '>=', '&&', '||'].includes(op)) {
        const result = '(' + L + ' ' + op + ' ' + R + ')';
        const output = numeric('bool', type.lanes);
        return expression(result, output);
      }
      if (op === '<<' || op === '>>') {
        const shift = cast(right, numeric('u32', type.lanes));
        const shifted = op === '<<' ? cast(left, numeric('u32', type.lanes)) : L;
        return expression('(' + itemName(type) + ')(' + shifted + ' ' + op + ' (' + shift + ' & 31u))', type);
      }
      if (type.base === 'i32' && ['+', '-', '*'].includes(op)) {
        const bits = numeric('u32', type.lanes);
        return expression('as_' + itemName(type) + '(' + cast(left, bits) + ' ' + op + ' ' + cast(right, bits) + ')', type);
      }
      return expression('(' + L + ' ' + op + ' ' + R + ')', type);
    }

    call(node, env) {
      if (node.callee.kind !== 'name') this.fail('expected a named function or constructor', node);
      const { token, template } = node.callee;
      const name = token.value;
      if (name === 'arrayLength') {
        const arg = node.args[0];
        if (node.args.length !== 1 || arg?.token.value !== '&') this.fail('arrayLength expects a Studio buffer address', node);
        const value = this.expr(arg.value, env);
        if (value.capacity === undefined) this.fail('arrayLength expects a Studio buffer address', node);
        return expression(value.capacity + 'u', unsigned);
      }

      const args = node.args.map((arg) => this.expr(arg, env));
      const fn = this.functions.get(name);
      if (fn) {
        if (fn.attrs.has('compute') || args.length !== fn.params.length) this.fail('invalid call to "' + name + '"', node);
        this.used.add(fn);
        const parameters = fn.params.map((param, index) => cast(args[index], this.resolveType(param.type)));
        return expression('wg_fn_' + name + '(' + [...parameters, ...this.helperArguments()].join(', ') + ')',
          this.resolveType(fn.type));
      }
      if (name === 'bitcast') {
        if (!template || args.length !== 1) this.fail('invalid bitcast', node);
        const type = this.resolveType(template.element);
        return expression('as_' + itemName(type) + '(' + cast(args[0], concrete(args[0].type)) + ')', type);
      }
      if (name === 'select') {
        if (args.length !== 3) this.fail('invalid select', node);
        const type = concrete(common(args[0].type, args[1].type));
        const values = args.slice(0, 2).map((value) => cast(value, type));
        if (type.base === 'bool') {
          return expression('(' + args[2].code + ' ? ' + values[1] + ' : ' + values[0] + ')', type);
        }
        const mask = type.lanes === 1 || args[2].type.lanes > 1 ? args[2].code : '-(int)(' + args[2].code + ')';
        return expression('select(' + [...values, '(' + itemName(numeric(type.base === 'u32' ? 'u32' : 'i32', type.lanes)) + ')(' + mask + ')'].join(', ') + ')', type);
      }
      if (name === 'workgroupBarrier' || name === 'storageBarrier') {
        return expression('barrier(' + (name === 'workgroupBarrier' ? 'CLK_LOCAL_MEM_FENCE' : 'CLK_GLOBAL_MEM_FENCE') + ')', voidType);
      }

      if (['i32', 'u32', 'f32', 'bool', 'array'].includes(name) || /^vec[234][fiub]?$/.test(name) || this.types.has(name)) {
        const bareVector = /^vec([234])$/.exec(name);
        let type;
        if (bareVector && !template && args.length) {
          const element = args.map((arg) => arg.type).reduce(common);
          type = numeric(concrete(element).base, Number(bareVector[1]));
        } else if (name === 'array' && (!template || !template.count) && args.length) {
          const element = template?.element ?? { name: concrete(args.map((arg) => arg.type).reduce(common)).base, token };
          const count = { kind: 'number', token: { ...token, value: String(args.length) } };
          type = this.resolveType({ name, token, element, count }, env);
        } else {
          type = this.resolveType(template ?? { name, token }, env);
        }
        if (!args.length) return expression(zero(type), type);
        if (type.fields) {
          const values = Array.from(type.fields.values(), (field, i) => cast(args[i], field));
          return expression('(' + itemName(type) + '){' + values.join(', ') + '}', type);
        }
        if (type.count) {
          return expression('(' + itemName(type) + '){{' + args.map((arg) => cast(arg, type.element)).join(', ') + '}}', type);
        }
        if (args.length === 1) return expression(cast(args[0], type), type);
        const values = args.map((arg) => cast(arg, numeric(type.base, arg.type.lanes)));
        return expression('(' + itemName(type) + ')(' + values.join(', ') + ')', type);
      }

      if (!args.length || (!singleMath.has(name) && !combineMath.has(name))) this.fail('unsupported function "' + name + '"', node);
      let type = concrete(args[0].type);
      let result = type;
      let builtin = name;
      let values = args.map((arg) => arg.code);
      if (name === 'fract') {
        const key = itemName(type);
        builtin = 'wg_fract_' + key;
        this.fractTypes.set(key, builtin);
      } else if (name === 'saturate') {
        builtin = 'clamp';
        values.push(zero(type), '(' + itemName(type) + ')(1)');
      } else if (name === 'abs' && type.base === 'f32') {
        builtin = 'fabs';
      } else if (['inverseSqrt', 'faceForward', 'countOneBits', 'countLeadingZeros'].includes(name)) {
        builtin = { inverseSqrt: 'rsqrt', faceForward: 'faceforward', countOneBits: 'popcount', countLeadingZeros: 'clz' }[name];
      } else if (name === 'reverseBits') {
        this.fail('reverseBits is not supported on OpenCL 1.2', node);
      } else if (name === 'length' || name === 'distance' || name === 'dot') {
        result = numeric(type.base);
      } else if (name !== 'ldexp' && name !== 'refract') {
        type = concrete(args.map((arg) => arg.type).reduce(common));
        result = type;
        values = args.map((arg) => cast(arg, type));
        if (type.base === 'f32' && (name === 'min' || name === 'max')) builtin = 'f' + name;
      }
      const code = builtin + '(' + values.join(', ') + ')';
      return expression(name === 'abs' && type.base === 'i32' ? 'as_' + itemName(type) + '(' + code + ')' : code, result);
    }

    storageIndex(node, env) {
      if (node.kind === 'member' || node.kind === 'index') {
        if (node.kind === 'index' && node.base.kind === 'name') {
          const base = this.expr(node.base, env);
          if (base.capacity !== undefined) return { node, capacity: base.capacity };
        }
        return this.storageIndex(node.base, env);
      }
      return null;
    }

    update(node, env, inline = false) {
      if (!node) return '';
      if (node.kind === 'expression') return this.expr(node.value, env).code;
      if (node.kind === 'declare') {
        const initial = node.value && this.expr(node.value, env);
        if (!initial && !node.type) this.fail('variable has no type or initial value', node);
        const type = node.type ? this.resolveType(node.type, env) : concrete(initial.type);
        if (!itemName(type)) this.fail('runtime-sized private array', node);
        const name = userName(node.name);
        env.set(node.name, expression(name, type));
        return itemName(type) + ' ' + name + ' = ' + (initial ? cast(initial, type) : zero(type));
      }
      if (node.target.kind === 'name' && node.target.token.value === '_') return '(void)(' + this.expr(node.value, env).code + ')';
      const storage = this.storageIndex(node.target, env);
      const scope = storage ? new Map(env) : env;
      const indexName = 'wg_index_' + this.tempId++;
      if (storage) scope.set(storage.node, indexName);
      const target = this.expr(node.target, scope);
      const rhs = node.value && this.expr(node.value, env);
      const assignment = (value) => {
        if (!rhs) return target.code + node.op;
        const op = node.op;
        if (op === '%=' && target.type.base === 'f32') return target.code + ' = fmod(' + target.code + ', ' + value + ')';
        return target.code + ' ' + op + ' ' + value;
      };
      if (!storage) return assignment(rhs && cast(rhs, target.type));
      if (inline) this.fail('a storage write in a for-loop initializer or update is not supported', node);
      const index = this.expr(storage.node.index, env);
      const valueName = 'wg_value_' + this.tempId++;
      return '{ uint ' + indexName + ' = (uint)(' + index.code + '); ' +
        (rhs ? itemName(target.type) + ' ' + valueName + ' = ' + cast(rhs, target.type) + '; ' : '') +
        'if (' + indexName + ' < ' + storage.capacity + 'u) ' + assignment(valueName) + '; }';
    }

    block(body, env, depth, returnType) {
      const indent = '    '.repeat(depth);
      const scope = new Map(env);
      return '{\n' + body.map((node) => this.statement(node, scope, depth + 1, returnType)).join('\n') + '\n' + indent + '}';
    }

    statement(node, env, depth, returnType) {
      const indent = '    '.repeat(depth);
      const block = (body, scope = env) => this.block(body, scope, depth, returnType);
      const cond = (value) => value ? this.expr(value, env).code : 'true';
      let code;
      switch (node.kind) {
        case 'block': code = block(node.body); break;
        case 'if':
          code = 'if (' + cond(node.condition) + ') ' + block(node.body);
          if (node.otherwise) code += ' else ' + block(node.otherwise);
          break;
        case 'while': code = 'while (' + cond(node.condition) + ') ' + block(node.body); break;
        case 'for': {
          const scope = new Map(env);
          const init = this.update(node.init, scope, true);
          const condition = node.condition ? this.expr(node.condition, scope).code : '';
          const next = this.update(node.next, scope, true);
          code = 'for (' + [init, condition, next].join('; ') + ') ' + block(node.body, scope);
          break;
        }
        case 'switch': {
          const value = this.expr(node.value, env);
          const labels = (items) => items.map((item) => indent + '    ' +
            (item ? 'case ' + cast(this.expr(item, env), value.type) : 'default') + ':').join('\n');
          code = 'switch (' + value.code + ') {\n' + node.cases.map((branch) => labels(branch.labels) + ' ' +
            this.block([...branch.body, { kind: 'break' }], env, depth + 1, returnType)).join('\n') + '\n' + indent + '}';
          break;
        }
        case 'return':
          code = 'return' + (node.value ? ' ' + cast(this.expr(node.value, env), returnType) : '') + ';';
          break;
        case 'break': case 'continue': code = node.kind + ';'; break;
        case 'empty': code = ';'; break;
        default: code = this.update(node, env) + ';';
      }
      return indent + code;
    }

    signature(fn, entry) {
      const params = this.resources.map((item) => item.capacity === undefined ? 'uint ' + item.code :
        itemName({ pointer: 'storage', element: item.type, readOnly: item.readOnly }) + ' ' + item.code);
      if (entry) {
        const values = fn.attrs.get('workgroup_size') ?? [];
        if (values.length < 1 || values.length > 3) this.fail('invalid compute workgroup size', fn);
        const group = [0, 1, 2].map((axis) => values[axis] ? this.expr(values[axis], new Map()).code : '1');
        return '__kernel __attribute__((reqd_work_group_size(' + group.join(', ') + '))) void wgstudio_kernel(' + params.join(', ') + ')';
      }
      params.unshift(...fn.params.map((param) => itemName(this.resolveType(param.type)) + ' ' + userName(param.name)));
      params.push(...this.privateVariables.map((item) => '__private ' + itemName(item.type) + '* ' + item.pointer));
      return 'static inline ' + itemName(this.resolveType(fn.type)) + ' wg_fn_' + fn.name + '(' + (params.join(', ') || 'void') + ')';
    }

    functionBody(fn, entry) {
      const env = new Map();
      const inputs = entry ? this.privateVariables.flatMap((item) => [
        '    ' + item.declare + ';',
        '    __private ' + itemName(item.type) + '* ' + item.pointer + ' = &' + item.value + ';',
      ]) : [];
      for (const param of fn.params) {
        const type = this.resolveType(param.type);
        const name = userName(param.name);
        env.set(param.name, expression(name, type));
        if (!entry) continue;
        const builtin = param.attrs.get('builtin')?.[0]?.token.value;
        let code;
        if (Object.hasOwn(builtinVectors, builtin)) {
          code = '(uint3)(' + [0, 1, 2].map((axis) => '(uint)' + builtinVectors[builtin] + '(' + axis + ')').join(', ') + ')';
        } else if (builtin === 'local_invocation_index') {
          code = '(uint)(get_local_id(0) + get_local_size(0) * (get_local_id(1) + get_local_size(1) * get_local_id(2)))';
        } else {
          this.fail('unsupported compute builtin "' + builtin + '"', fn);
        }
        inputs.push('    ' + itemName(type) + ' ' + name + ' = ' + code + ';');
      }
      const block = this.block(fn.body, env, 0, this.resolveType(fn.type));
      return inputs.length ? '{\n' + inputs.join('\n') + block.slice(1) : block;
    }

    emit() {
      const entrySignature = this.signature(this.entry, true);
      const entryBody = this.functionBody(this.entry, true);
      const helpers = [];
      for (const fn of this.used) {
        helpers.push({ signature: this.signature(fn, false), body: this.functionBody(fn, false) });
      }
      const math = Array.from(this.fractTypes, ([type, name]) =>
        'static inline ' + type + ' ' + name + '(' + type + ' value) { return value - floor(value); }');
      return [
        '// Generated from WGSL by WebGPUStudio. OpenCL C 1.2.',
        ...this.prelude, ...math,
        ...helpers.map(({ signature }) => signature + ';'),
        ...helpers.map(({ signature, body }) => signature + ' ' + body),
        entrySignature + ' ' + entryBody, '',
      ].join('\n\n');
    }
  }

  function translate(source, entry, bindings) {
    const parser = new Parser(source);
    return new OpenClEmitter(parser.module(), entry, bindings, parser).emit();
  }

  global.WebGPUStudioOpenCL = { translate };
})(typeof window !== 'undefined' ? window : globalThis);
