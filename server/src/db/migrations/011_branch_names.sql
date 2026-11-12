-- The two older branches are now called Marripalem (was Madhavadhara) and Simhachalam (was
-- Pendurthi). Rename them where they still carry the old names, so the old names appear nowhere.
UPDATE branches SET name = 'Marripalem', code = 'MRP',
       address = replace(address, 'Madhavadhara', 'Marripalem'),
       email = CASE WHEN email = 'mdh@lyftgo.in' THEN 'mrp@lyftgo.in' ELSE email END
 WHERE name = 'Madhavadhara';
UPDATE branches SET name = 'Simhachalam', code = 'SMH',
       address = replace(address, 'Pendurthi', 'Simhachalam'),
       email = CASE WHEN email = 'pdt@lyftgo.in' THEN 'smh@lyftgo.in' ELSE email END
 WHERE name = 'Pendurthi';
UPDATE biometric_devices SET name = replace(replace(name, 'Madhavadhara', 'Marripalem'), 'Pendurthi', 'Simhachalam')
 WHERE name ~ 'Madhavadhara|Pendurthi';
