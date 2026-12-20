// The "direct chat text message" test vector of the specification
// (spec/test-vectors.json, records[0] and frames[0]): the message "Hello"
// and the frame that stores it, the first request of a connection.
// `npm run check` compares this copy with the specification when the
// repository is around landing/.
export const VECTOR = {
  text: 'Hello',
  // the JSON header of the binary frame, as the client sends it
  header: '{"t":"put","v":1,"n":1,"box":"h4uLUWDBdNK_dPHF6GoPb7v_g1EZBSf6CKF71X4VFMo","token":"doyu4ewlADEtdET3jrOdFjj8mrqN9SFrb3yXokY2LuU"}',
  // the record: 0x01, a 24-byte nonce, then the sealed and padded message
  record: '01c0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d70fce936af4e6fbcb29e3a48981a9f71448f903a7dce6f6d378bee0966925735cf11a34d0ff1cbf4933cccb2eac21110a1a8772eb785653e21ebcca4a04d5be69e6aa59944dff1b39715e59e03dab0bd991379e4b4f24ad1d476c748fc9ab415e53dea7dcce17c35a13006ffc9e0472bf01f8837e86b63c8d923b9a0b1978f6aefbfc9d8868ced88746a2dcd3e190bef3c5b61902b96c22c9c0f52b749bcb5a2c4baf9b20a3e00427c22d222296f5204f842de2705c9b2280b712358cc25d868d54378977a2d2a92ff82f29bedb87dc7ba50b753a3b7ee5fc390a56ce5e4024ac1753e8b81bffa8467f21c6a9b27afc10891317b33cef938225338dc9b22234c075725fa37b81c2acb9f8d543173324fa',
};
