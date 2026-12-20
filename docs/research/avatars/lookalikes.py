"""How likely two chats in one list share their big features (an estimate).

Run: python3 lookalikes.py. For each style the "big features" are what a
glance at 40 px catches; which features count is a judgement, not a
measurement. Two pictures with the same big features still differ in the
small ones (eyes, mouth, spots), so this is the chance of a pair that has
to be looked at twice, not of two equal pictures.

p = chance that two random keys give the same big features
  = product over features of sum(p_i^2) (the features are independent);
chance of at least one such pair among n chats ~ 1 - exp(-n(n-1)/2 * p).
"""
import math

def sq(ps):
    return sum(p * p for p in ps)

def u(n):
    return 1 / n  # sum of squares of n equal chances

# animal: 12 animals; 7 take one of 8 fur colours, the panda has its own,
# the frog, pig, koala and lion one of 2 each
same_animal_and_fur = (1 / 12) ** 2 * (7 * (1 / 8) + 1 + 4 * (1 / 2))

STYLES = {
    'person: hair style, hair colour, skin, background, glasses or not': u(8) * u(8) * u(6) * u(12) * sq([0.4, 0.6]),
    'sprite: hair style, hair colour, skin, shirt hue, hat/glasses/none': u(6) * u(8) * u(6) * u(12) * u(3),
    'animal: animal, fur, background, bow/scarf/glasses/none': same_animal_and_fur * u(12) * sq([1 / 6, 1 / 6, 1 / 6, 1 / 2]),
    'creature: body hue, shape, number of eyes, what is on top': u(12) * u(4) * sq([1 / 4, 1 / 2, 1 / 4]) * u(8),
    'emoji: the emoji': u(84),
}

for name, p in STYLES.items():
    cells = [f'{name:68s} 1 in {1 / p:6.0f}']
    for n in (20, 50, 100):
        cells.append(f'{n} chats: {100 * (1 - math.exp(-n * (n - 1) / 2 * p)):3.0f}%')
    print('  '.join(cells))
