const fs = require('node:fs');

module.exports = () => fs.writeFileSync(`${process.env.TOY_OUT}/own-teardown`, 'ran');
