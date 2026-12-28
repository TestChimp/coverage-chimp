const fs = require('node:fs');

module.exports = class {
  onEnd() {
    fs.writeFileSync(`${process.env.TOY_OUT}/own-reporter`, 'ran');
  }
};
